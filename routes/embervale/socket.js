// Embervale live play: a presence relay on its own socket.io namespace.
// Each player sends one small "presence" object (position, chat, emotes, monster
// state from that region's host player...). The server keeps the latest one per
// player and forwards changes to everyone in the same room + channel.
// Busy rooms split into channels of CHANNEL_CAP players.
//
// Like routes/market/chatSocket.js, every handler is wrapped so a bad message can
// only fail that socket, never crash this shared backend.
const { verifyEmbervaleToken } = require("../../utils/embervaleAuth");
const { ZoneSim, hasSim, WORLD_BOSSES, MOBS } = require("./sim");
const { attachSocial, getParty } = require("./social");
const { attachTrade } = require("./trade");
const { attachMarket } = require("./market");
const { attachGuild } = require("./guild");
const { cleanDevice, attachMod, loadModeration, filterPresenceChat } = require("./mod");
const { attachArena } = require("./arena");
const { startGuildWar, attachGuildWar, attachGuildWarAdmin, warMonster, warOn } = require("./guildwar");
const { attachErrors } = require("./errors");
const { attachJourney } = require("./journey");
const { attachPlay } = require("./playday");
const { attachPvp } = require("./pvp");
const { attachBrawl } = require("./brawl");
const { attachSpire, startSpire, spireHits } = require("./spire");
const { attachSiege, startSiege } = require("./siege");
const { attachVoice } = require("./voice");
const { startMonitor, attachMonitor, fullHouse } = require("./monitor");
const { MOB_FULL_MS, MOB_IDLE_MS, mobDelta, mobSplit } = require("./netpack");
const { BOT_IDS } = require("./worldbots"); // (game v2.3.309) helper bots: marked, and not counted as players

const CHANNEL_CAP = 40;
const MAX_PRESENCE_BYTES = 12_000;
const MAX_MSGS_PER_SEC = 20;

// "room:channel" -> Set of socket ids
const channels = new Map();
let nsRef = null;
// "room:channel|region" -> { sim, idle } : server-run monsters, one per region that has players
const sims = new Map();
const TICK_MS = 100;
// Presence relay: players in the same region get every update; the rest of the channel gets a slim copy
// (no hits, monsters or ground loot) at most once a second, or at once when something they show changes.
const FAR_EVERY_MS = 1000;
const FAR_DROP = ["hx", "hv", "gl", "mb", "ev", "sp", "em", "wb", "sc", "rf"]; // sc, rf: skills and refines (game v2.3.312), shown only in the region
const slimPresence = (p) => { const o = {}; for (const k in p) if (!FAR_DROP.includes(k)) o[k] = p[k]; return o; };
const chatMark = (p) => { const ch = Array.isArray(p.ch) ? p.ch : []; const m = ch[ch.length - 1]; return m && typeof m === "object" ? String(m.i) : ""; };
const farKey = (p) => [p.z, p.n, p.lv, p.c, p.d ? 1 : 0, p.lk, p.vd, chatMark(p)].join("|");

// Batched player updates (game v2.3.126). Before, every update went out at once as its own "peer" message to every
// player in the area: about 31,000 sends a second at 450 players, half the server's time (tools/loadtest). Now the
// latest update of each player waits up to 50 ms and everyone in the area gets one "peers" message with all of them;
// the slim copies for the rest of the channel go out every 250 ms (they were already up to 1 s behind by design).
// Games that did not ask for batches (join without pb:1, an older version still open) get the old single messages.
// (game v2.3.127) Only what changed: a game that joins with pb:2 sends its update as the fields that changed since its
// last one (pd:1, _rm: fields gone), with a full one every few seconds and on entering an area. The server keeps the
// whole update (socket.data.presence) and notes which fields changed (socket.data.dirty: a Set, or true for "all");
// the next batch gives pb:2 games just those fields ({peer, pd:{...}, _rm:[...]}) and older games the whole update.
// (game v2.3.810) an area's first news goes out at once instead of waiting for the next beat (up to 50 ms late, 25 on
// average); the news after that waits until PEER_GAP_MS have passed since the last batch. With many players on the
// server the 50 ms beat alone does the sending, as before: it is the cheaper way (tools/loadtest).
const PEER_FLUSH_MS = 50;
const PEER_GAP_MS = 30;
const QUICK_MAX = 200; // players on the server
const nearAt = new Map(); // "room:channel@zone" -> when its last batch went out
const nearTimer = new Set();
function quickNear(ns, room) {
  if (nearTimer.has(room) || ns.sockets.size > QUICK_MAX) return;
  nearTimer.add(room);
  const t = setTimeout(() => { nearTimer.delete(room); try { flushNear(ns, room); } catch { /* the beat sends it */ } }, Math.max(1, PEER_GAP_MS - (Date.now() - (nearAt.get(room) || 0))));
  if (t.unref) t.unref();
}
const FAR_FLUSH_EVERY = 5; // far batches every 5th flush: 250 ms
const MAX_PRESENCE_KEYS = 90;
const nearBatch = new Map(); // "room:channel@zone" -> Set(peer socket ids with news)
const farBatch = new Map();  // "room:channel" -> Map(the sender's presence room or "" -> Map(peer id -> info))
const queueNear = (room, sid) => { let m = nearBatch.get(room); if (!m) nearBatch.set(room, (m = new Set())); m.add(sid); };
const queueFar = (key, near, info) => {
  let g = farBatch.get(key); if (!g) farBatch.set(key, (g = new Map()));
  let m = g.get(near || ""); if (!m) g.set(near || "", (m = new Map())); m.set(info.peer, info);
};
const infoOf = (so) => ({ peer: so.id, presence: so.data.presence, guest: !so.data.username, guild: so.data.guild ? { n: so.data.guild.name, e: so.data.guild.emblem } : null });
// what changed since the last batch, as an entry for pb:2 games (or the whole update when everything counts)
function deltaOf(so, full) {
  const dirty = so.data.dirty, p = so.data.presence;
  so.data.dirty = new Set();
  if (dirty === true || !dirty) return full;
  const pd = {}, rm = [];
  for (const k of dirty) { if (k in p) pd[k] = p[k]; else rm.push(k); }
  return rm.length ? { peer: so.id, pd, _rm: rm } : { peer: so.id, pd };
}
// a player who leaves: drop their waiting updates, so they do not come back after the "left" message
function unqueuePeer(sid, key, near) {
  if (near) nearBatch.get(near)?.delete(sid);
  const g = key && farBatch.get(key); if (g) for (const m of g.values()) m.delete(sid);
}
// one batch to everyone in a room: pb:2 games get the changes, pb:1 games the whole updates, older games one message each
// (skipPf: leave out pb:3 games, which got their own message)
function emitBatch(ns, room, exceptRoom, fullList, deltaList = fullList, skipPf = false) {
  const ids = ns.adapter.rooms.get(room);
  if (!ids || !fullList.length) return;
  const legacy = [], whole = [], skip = [];
  let modern = 0;
  for (const sid of ids) {
    const so = ns.sockets.get(sid); if (!so) continue;
    if (exceptRoom && so.rooms.has(exceptRoom)) continue;
    if (skipPf && so.data.pf) skip.push(sid);
    else if (!so.data.pb) legacy.push(so); else if (!so.data.pd && deltaList !== fullList) whole.push(sid); else modern++;
  }
  if (modern) {
    let to = ns.to(room);
    if (exceptRoom) to = to.except(exceptRoom);
    for (const so of legacy) skip.push(so.id);
    skip.push(...whole);
    if (skip.length) to = to.except(skip);
    to.emit("peers", { p: deltaList }); // each game skips its own entry
  }
  if (whole.length) ns.to(whole).emit("peers", { p: fullList });
  for (const so of legacy) for (const info of fullList) if (info.peer !== so.id) so.emit("peer", info);
}
function flushNear(ns, room) {
  const set = nearBatch.get(room);
  if (!set) return;
  nearBatch.delete(room); nearAt.set(room, Date.now());
  const full = [], delta = [];
  for (const sid of set) {
    const so = ns.sockets.get(sid);
    if (!so || !so.data.presence || so.data.presRoom !== room) continue;
    const f = infoOf(so); full.push(f); delta.push(deltaOf(so, f));
  }
  emitBatch(ns, room, null, full, delta);
}
let flushN = 0;
function flushPeers(ns) {
  for (const room of [...nearBatch.keys()]) if (!nearTimer.has(room)) flushNear(ns, room);
  if (nearAt.size > 500) nearAt.clear();
  if (++flushN % FAR_FLUSH_EVERY) return;
  for (const [key, g] of farBatch) {
    farBatch.delete(key);
    // (game v2.3.128, pb:3) one message to the whole channel with every slim copy (f:1); each game skips the players in
    // its own area (it has their full updates). Before, a game got one far message per other busy area, ~10 every 250 ms.
    const ids = ns.adapter.rooms.get(key);
    let pf = 0, other = [];
    if (ids) for (const sid of ids) { const so = ns.sockets.get(sid); if (so && so.data.pf) pf++; else other.push(sid); }
    if (pf) { const all = []; for (const m of g.values()) for (const v of m.values()) all.push(v); (other.length ? ns.to(key).except(other) : ns.to(key)).emit("peers", { f: 1, p: all }); }
    if (other.length) for (const [near, m] of g) emitBatch(ns, key, near || null, [...m.values()], undefined, true);
  }
}

// #40 world bosses: each channel gets one boss at a time, in that boss's region.
// The times can be shortened with env vars (handy for tests); the defaults suit real play.
const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
const WB_FIRST = num(process.env.EMBER_WB_FIRST_MS, 5 * 60_000);  // after a channel opens
const WB_EVERY = num(process.env.EMBER_WB_EVERY_MS, 30 * 60_000); // after a boss falls or leaves
const WB_LIFE = num(process.env.EMBER_WB_LIFE_MS, 20 * 60_000);   // how long one stays before it leaves
const bosses = new Map(); // channel key -> { next, active: { b, z, until, key } | null, last }

/* (game v2.3.424, user report: "the boss comes back after 3 seconds") a region nobody is in is dropped after a minute and
   made again, all its monsters alive, when someone comes back (and a channel change or a reconnect lands in a fresh
   one too), so a boss killed a moment before was standing there again. A boss's (and mini-boss's) death is now kept
   here by region and monster slot in real time, and a region made again starts with that boss still down until its
   own respawn time has passed. */
const bossDown = new Map(); // region key -> Map(monster slot -> Date.now() when it comes back)
let warNs = null; // the game's namespace, for the guild war's merit points
function ensureSim(key, zone) {
  let s = sims.get(key);
  if (!s && hasSim(zone)) {
    s = { sim: new ZoneSim(zone), zone, idle: 0 }; s.sim.partyOf = getParty; sims.set(key, s);
    const sim = s.sim, downs = bossDown.get(key), nowMs = Date.now();
    if (downs) for (const [idx, back] of downs) {
      const m = sim.mobs[idx];
      if (back <= nowMs || !m || !m.d || !m.d.boss) { downs.delete(idx); continue; }
      m.dead = true; m.hp = 0; m.slamAt = 0; m.respawnAt = sim.now + (back - nowMs) / 1000;
    }
    const kill0 = sim.kill.bind(sim);
    sim.kill = (m) => {
      const dmg = m && m.dmg, r = kill0(m); // kill0 starts a new damage list
      try { if (warNs) warMonster(warNs, key, zone, m, dmg); } catch { /* ignore */ }
      try {
        if (m && m.d && m.d.boss && !m.world && Number.isInteger(m.idx) && m.idx < sim.base) {
          if (!bossDown.has(key)) bossDown.set(key, new Map());
          bossDown.get(key).set(m.idx, Date.now() + Math.max(0, m.respawnAt - sim.now) * 1000);
        }
      } catch { /* ignore */ }
      return r;
    };
  }
  return s;
}

const cleanRoom = (r) => String(r ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 24) || "world";

function pickChannel(room) {
  for (let n = 1; n < 1000; n++) {
    const key = `${room}:${n}`;
    const set = channels.get(key);
    if (!set || set.size < CHANNEL_CAP) return { key, n };
  }
  return { key: `${room}:1000`, n: 1000 };
}

function onlineCount() {
  let n = 0;
  for (const set of channels.values()) for (const id of set) if (!BOT_IDS.has(id)) n++;
  return n;
}

function playerName(ns, channel, id) {
  const ids = ns.adapter.rooms.get(channel);
  if (ids) for (const sid of ids) {
    const p = ns.sockets.get(sid)?.data.presence;
    if (p && String(p.id || sid).slice(0, 16) === id) return String(p.n || "Someone").slice(0, 16);
  }
  return "Someone";
}

function bossTick(ns, nowMs) {
  for (const ch of channels.keys()) if (!bosses.has(ch)) bosses.set(ch, { next: nowMs + WB_FIRST, active: null, last: null });
  for (const [ch, st] of bosses) {
    if (!channels.has(ch)) { // channel emptied: drop its boss
      if (st.active) sims.get(st.active.key)?.sim.removeBoss();
      bosses.delete(ch); continue;
    }
    const a = st.active;
    if (a) {
      const s = sims.get(a.key);
      if (!s || !s.sim.wb || s.sim.wb.dead) { st.active = null; st.next = nowMs + WB_EVERY; continue; }
      if (nowMs >= a.until) {
        s.sim.removeBoss(); st.active = null; st.next = nowMs + WB_EVERY;
        ns.to(ch).emit("wboss", { k: "gone", b: a.b, z: a.z });
      }
      continue;
    }
    if (nowMs < st.next || !WORLD_BOSSES.length) continue;
    // pick a boss, avoiding the last one when there is a choice
    const pool = WORLD_BOSSES.length > 1 ? WORLD_BOSSES.filter((b) => b !== st.last) : WORLD_BOSSES;
    const b = pool[Math.floor(Math.random() * pool.length)], z = MOBS[b].world, key = `${ch}|${z}`;
    const s = ensureSim(key, z);
    if (!s) { st.next = nowMs + WB_EVERY; continue; }
    s.sim.addBoss(b);
    st.active = { b, z, until: nowMs + WB_LIFE, key }; st.last = b;
    s.sim.onBossDown = (m, mvpId) => {
      const mvp = mvpId ? playerName(ns, ch, mvpId) : null;
      st.active = null; st.next = Date.now() + WB_EVERY;
      ns.to(ch).emit("wboss", { k: "down", b, z, mvp });
    };
    ns.to(ch).emit("wboss", { k: "up", b, z, left: Math.round(WB_LIFE / 1000) });
  }
}

// a region's monsters to everyone in it (every tick, and at once after hits land: see flushHits).
// Lighter since the game's v1.84.0: between full lists only the monsters that changed go out (games that sent dz:1),
// nothing at all when nothing changed (but a small update every second), and nothing to players whose game is in the
// background (hd): they get a full list the moment they come back (forceFull).
function sendMobs(ns, key, s, force) {
  const now = Date.now(), wb = s.sim.bossState(), snap = s.sim.snapshot(), evs = s.sim.evs;
  const lastEv = evs.length ? evs[evs.length - 1].i : 0, wbKey = wb ? JSON.stringify(wb) : "";
  const hidden = []; let allDelta = true, allEvNew = true, allMove = true;
  for (const sid of ns.adapter.rooms.get(key) || []) {
    const so = ns.sockets.get(sid); if (!so) continue;
    if (so.data.presence && so.data.presence.hd) hidden.push(sid); else { if (!so.data.mobDelta) allDelta = false; if (!so.data.evNew) allEvNew = false; if (!so.data.mobMove) allMove = false; }
  }
  const md = !force && !s.forceFull && allDelta && s.lastSnap && now - (s.fullAt || 0) < MOB_FULL_MS ? mobDelta(s.lastSnap, snap) : null;
  let msg;
  if (!md) { msg = { z: s.zone, mb: snap, ev: evs, ...(wb ? { wb } : {}) }; s.fullAt = now; s.forceFull = false; }
  else {
    if (!md.length && lastEv === s.lastEv && wbKey === s.lastWb && now - (s.sentAt || 0) < MOB_IDLE_MS) return;
    // (game v2.3.128, dz:2) only the events since the last message (en:1), not the last 32 again each time
    const ev = lastEv === s.lastEv ? null : allEvNew ? evs.filter((e) => e.i > (s.lastEv || 0)) : evs;
    const sp = allMove ? mobSplit(s.lastSnap, md) : null;
    msg = { z: s.zone, md: sp ? sp.md : md, ...(sp && sp.mm.length ? { mm: sp.mm } : {}), ...(ev ? { ev } : {}), ...(ev && allEvNew ? { en: 1 } : {}), ...(wb ? { wb } : {}) };
  }
  s.sentAt = now; s.lastSnap = snap; s.lastEv = lastEv; s.lastWb = wbKey;
  (hidden.length ? ns.to(key).except(hidden) : ns.to(key)).emit("mobs", msg);
}
// Hits on the server's monsters show to everyone right away instead of at the next tick (up to 100 ms later): a kill,
// its loot and the HP bar arrive about as soon as the hit does. At most one extra send per region every 40 ms.
const FLUSH_GAP_MS = 40;
function flushHits(ns, key, s) {
  if (s.flushT) return;
  const wait = FLUSH_GAP_MS - (Date.now() - (s.sentAt || 0));
  if (wait <= 0) { sendMobs(ns, key, s); return; }
  if (wait >= TICK_MS - 10) return; // the tick is about to send anyway
  s.flushT = setTimeout(() => { s.flushT = null; try { if (sims.get(key) === s) sendMobs(ns, key, s); } catch { /* ignore */ } }, wait);
  if (s.flushT.unref) s.flushT.unref();
}

function attachEmbervale(io) {
  const ns = io.of("/embervale");
  nsRef = ns;

  // Run every active region's monsters and send each region its state ~10 times a second.
  setInterval(() => {
    for (const [key, s] of sims) {
      try {
        const ids = ns.adapter.rooms.get(key);
        const players = [];
        if (ids) for (const sid of ids) {
          const p = ns.sockets.get(sid)?.data.presence;
          if (p) players.push({ id: String(p.id || sid).slice(0, 16), x: Number(p.x) || 0, y: Number(p.y) || 0, dead: !!p.d, away: !!p.hd });
        }
        if (!players.length) {
          if (s.sim.wb && !s.sim.wb.dead) { s.idle = 0; continue; } // keep a region with a waiting world boss alive
          s.idle += TICK_MS; if (s.idle > 60_000) sims.delete(key); continue;
        }
        s.idle = 0;
        if (warOn(key) !== !!s.sim.war) { s.sim.setWar(!s.sim.war); s.forceFull = true; }
        s.sim.tick(TICK_MS / 1000, players);
        sendMobs(ns, key, s);
      } catch (err) {
        sims.delete(key); // a broken region restarts fresh next time someone is there
      }
    }
  }, TICK_MS).unref();
  setInterval(() => { try { flushPeers(ns); } catch { /* never let a bad batch stop the others */ } }, PEER_FLUSH_MS).unref();
  setInterval(() => { try { bossTick(ns, Date.now()); } catch { /* never let the boss timer break the game */ } }, 1000).unref();
  warNs = ns; startGuildWar(ns); // the evening guild war over Emberkeep
  startSiege(ns, sims, channels); // monsters attack Hearthvale three times a day
  startSpire(ns); // the Sigil Spire: private challenge rooms
  startMonitor(io, ns); // server health for the admin window, and the full-house limit

  // Logging in is optional: guests can play too (their progress stays on their device).
  // A banned account is turned away (the message starts with "banned:" so the game shows it and does not fall back).
  ns.use(async (socket, next) => {
    const token = socket.handshake.auth?.token;
    socket.data.username = null;
    if (token) {
      try { socket.data.username = verifyEmbervaleToken(token).username; } catch { /* expired token: play as guest */ }
    }
    const full = fullHouse(socket.data.username); // launch day: a friendly "busy" instead of a slow game for everyone
    if (full) return next(new Error(full));
    try {
      const banned = await loadModeration(socket);
      if (banned) return next(new Error(banned));
    } catch { /* database hiccup: let them in */ }
    next();
  });

  ns.on("connection", (socket) => {
    attachSocial(socket, ns); // whispers, parties, friends
    attachMonitor(socket);    // admin window: the "Server" tab
    attachTrade(socket, ns);  // trading and player shops
    attachMarket(socket, ns); // the market board (sell to players who are offline)
    attachGuild(socket, ns);  // guilds (accounts only)
    attachMod(socket, ns);    // reports, and admin mute / kick / ban
    attachArena(socket, ns);  // ranked arena matches
    attachGuildWar(socket, ns); // Emberkeep guild war: owner, schedule
    attachGuildWarAdmin(socket, ns);
    attachBrawl(socket, ns);  // the open arena: no queue, up to 20 fighters
    attachSpire(socket, ns);  // the Sigil Spire (challenge tower)
    attachSiege(socket);      // the invasion of Hearthvale
    attachVoice(socket, ns);  // party voice chat: passes the connection setup between party members
    attachPvp(socket, ns);    // player fights: the server checks every hit on another player
    attachErrors(socket);     // admin window: players' script errors
    attachJourney(socket);    // admin window: new players' first days
    attachPlay(socket);       // admin window: who comes back, what gets used, speed
    const peerInfo = (pres) => ({ peer: socket.id, presence: pres === undefined ? socket.data.presence || null : pres, guest: !socket.data.username, guild: socket.data.guild ? { n: socket.data.guild.name, e: socket.data.guild.emblem } : null });
    // slim copies for the rest of the channel: at once when what they show changes, else at most once a second
    let farAt = 0, farTimer = null, farLast = "";
    const sendFar = () => {
      farTimer = null; farAt = Date.now();
      const p = socket.data.presence, key = socket.data.channel;
      if (!p || !key) return;
      farLast = farKey(p);
      const near = socket.data.presRoom;
      queueFar(key, near, peerInfo(slimPresence(p)));
    };
    const relay = (zoneChanged) => {
      const p = socket.data.presence, near = socket.data.presRoom;
      if (near) { queueNear(near, socket.id); quickNear(ns, near); }
      const urgent = zoneChanged || farKey(p) !== farLast;
      if (urgent || Date.now() - farAt >= FAR_EVERY_MS) { if (farTimer) { clearTimeout(farTimer); farTimer = null; } sendFar(); }
      else if (!farTimer) farTimer = setTimeout(() => { try { sendFar(); } catch { /* ignore */ } }, FAR_EVERY_MS - (Date.now() - farAt));
    };
    let tokens = MAX_MSGS_PER_SEC, last = Date.now();

    const leave = () => {
      const key = socket.data.channel;
      if (!key) return;
      const set = channels.get(key);
      if (set) { set.delete(socket.id); if (!set.size) channels.delete(key); }
      unqueuePeer(socket.id, key, socket.data.presRoom);
      socket.leave(key);
      socket.to(key).emit("left", { peer: socket.id });
      socket.data.channel = null;
      if (socket.data.zoneRoom) socket.leave(socket.data.zoneRoom);
      if (socket.data.presRoom) socket.leave(socket.data.presRoom);
      if (farTimer) { clearTimeout(farTimer); farTimer = null; }
      socket.data.zone = socket.data.zoneRoom = socket.data.presRoom = null;
    };

    socket.on("join", (msg) => {
      try {
        leave();
        socket.data.pb = msg?.pb >= 1 && msg?.pb <= 3; // the game takes batched "peers" messages
        socket.data.pd = msg?.pb === 2 || msg?.pb === 3; // ...and only the changes (game v2.3.127)
        socket.data.pf = msg?.pb === 3;                   // ...and one far message for the whole channel (game v2.3.128)
        socket.data.dv = cleanDevice(msg?.dv);            // what they play on, shown to admins only (game v2.3.757)
        const { key, n } = pickChannel(cleanRoom(msg?.room));
        if (!channels.has(key)) channels.set(key, new Set());
        channels.get(key).add(socket.id);
        socket.data.channel = key;
        socket.join(key);
        const peers = [];
        for (const id of channels.get(key)) {
          if (id === socket.id) continue;
          const s = ns.sockets.get(id);
          if (s && s.data.presence) peers.push({ peer: id, presence: s.data.presence, guest: !s.data.username, guild: s.data.guild ? { n: s.data.guild.name, e: s.data.guild.emblem } : null });
        }
        socket.emit("joined", { channel: n, peers, account: socket.data.username, sim: true, pd: 1 }); // pd: send us only the changes
        const wb = bosses.get(key)?.active; // tell a newcomer about a boss that is already out
        if (wb) socket.emit("wboss", { k: "up", b: wb.b, z: wb.z, left: Math.max(0, Math.round((wb.until - Date.now()) / 1000)), late: 1 });
      } catch (err) {
        socket.emit("error", { error: "Could not join" });
      }
    });

    // ping: the game times this round trip to show each player's connection (answers at most a few times a second)
    let pingLast = 0;
    socket.on("pingc", (t, ack) => {
      if (typeof ack !== "function") return;
      const now = Date.now();
      if (now - pingLast < 500) return;
      pingLast = now;
      ack(typeof t === "number" ? t : 0);
    });

    socket.on("presence", (msg) => {
      try {
        const now = Date.now();
        tokens = Math.min(MAX_MSGS_PER_SEC, tokens + ((now - last) / 1000) * MAX_MSGS_PER_SEC);
        last = now;
        if (tokens < 1) return; // too chatty: drop
        tokens -= 1;
        if (!socket.data.channel || !msg || typeof msg !== "object" || Array.isArray(msg)) return;
        if (JSON.stringify(msg).length > MAX_PRESENCE_BYTES) return;
        filterPresenceChat(socket, msg); // a muted player's chat is dropped; the rest is kept as report evidence
        if (BOT_IDS.has(socket.id)) msg.bot = 1; else delete msg.bot; // only the server says who is a helper bot (worldbots.js)
        const wasHidden = !!(socket.data.presence && socket.data.presence.hd);
        let presence;
        if (msg.pd === 1) { // only what changed: fold it into the whole update we keep
          presence = socket.data.presence;
          if (!presence) return; // a change with nothing to apply it to: the game sends a whole one soon
          const dirty = socket.data.dirty instanceof Set ? socket.data.dirty : null;
          for (const k in msg) { if (k === "pd" || k === "_rm") continue; presence[k] = msg[k]; if (dirty) dirty.add(k); }
          if (Array.isArray(msg._rm)) for (const k of msg._rm.slice(0, 40)) { if (typeof k !== "string") continue; delete presence[k]; if (dirty) dirty.add(k); }
          if (Object.keys(presence).length > MAX_PRESENCE_KEYS) { socket.data.presence = null; return; }
        } else { presence = msg; socket.data.presence = presence; socket.data.dirty = true; }
        socket.data.mobDelta = presence.dz === 1 || presence.dz === 2;
        socket.data.mobMove = presence.dm === 1; // takes small moves (mm, netpack.js)
        socket.data.evNew = presence.dz === 2; // takes monster events once each (en:1)
        if (wasHidden && !presence.hd && socket.data.zoneRoom) { const sb = sims.get(socket.data.zoneRoom); if (sb) sb.forceFull = true; }

        // keep the socket in a per-region room so it gets that region's monster updates
        const zone = typeof presence.z === "string" ? presence.z.slice(0, 16) : null;
        const moved = zone !== socket.data.zone;
        if (moved) {
          // the region's presence room: full updates flow between everyone in it
          if (socket.data.presRoom) socket.leave(socket.data.presRoom);
          socket.data.presRoom = zone && zone !== "spire" ? `${socket.data.channel}@${zone}` : null;
          if (socket.data.presRoom) {
            socket.join(socket.data.presRoom);
            // catch up on everyone already here (they may be standing still and sending nothing)
            for (const id of ns.adapter.rooms.get(socket.data.presRoom) || []) {
              if (id === socket.id) continue;
              const s = ns.sockets.get(id);
              if (s && s.data.presence) socket.emit("peer", { peer: id, presence: s.data.presence, guest: !s.data.username, guild: s.data.guild ? { n: s.data.guild.name, e: s.data.guild.emblem } : null });
            }
          }
        }
        relay(moved);
        if (moved) {
          if (socket.data.zoneRoom) socket.leave(socket.data.zoneRoom);
          socket.data.zone = zone;
          socket.data.zoneRoom = zone && (hasSim(zone) || zone === "siege") ? `${socket.data.channel}|${zone}` : null;
          socket.data.hxSeen = 0;
          if (socket.data.zoneRoom) { socket.join(socket.data.zoneRoom); const sa = ensureSim(socket.data.zoneRoom, zone); if (sa) sa.forceFull = true; }
        }
        if (zone === "spire") spireHits(ns, socket, presence, msg);
        // hits this player reports on the server's monsters
        const s = socket.data.zoneRoom && sims.get(socket.data.zoneRoom);
        if (s && Array.isArray(msg.hx)) { // new hits come with a change of hx
          const who = { id: String(presence.id || socket.id).slice(0, 16), x: Number(presence.x) || 0, y: Number(presence.y) || 0, lv: presence.lv, rb: presence.rb === 1, j3: presence.j3 === 1, party: socket.data.partyId || null, bot: BOT_IDS.has(socket.id) };
          let hit = false;
          for (const h of msg.hx.slice(-24)) {
            if (!h || typeof h !== "object") continue;
            const i = Number(h.i);
            if (!(i > (socket.data.hxSeen || 0))) continue;
            socket.data.hxSeen = i;
            s.sim.hit(who, h);
            hit = true;
          }
          if (hit) flushHits(ns, socket.data.zoneRoom, s);
        }
      } catch {
        /* ignore bad presence */
      }
    });

    socket.on("disconnect", () => {
      try { leave(); } catch { /* ignore */ }
    });
  });
}

module.exports = { attachEmbervale, onlineCount, _bosses: bosses, _sims: sims, _ensureSim: ensureSim };
