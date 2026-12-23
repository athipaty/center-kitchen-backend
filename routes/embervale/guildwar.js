// Embervale guild war: guilds fight over the Ember Crystal in Emberkeep.
// Every evening (20:00 Thailand time, 15 minutes) the war opens. The server watches where players stand:
// a guild alone in the ring around the crystal for CAPTURE_S seconds takes it; the holder scores a point a
// second; rival guilds in the ring stall a capture. The guild with the most points owns the keep until the
// next war (stored per room in ember_keeps). Fighting between players in the keep happens in their games,
// like duels; the score only depends on positions, which the server sees.
// (game v2.3.678) The three floors below have a flag each: a guild alone in its ring for FLAG_S seconds takes it. A flag
// brings a few points a minute and is where that guild's fallen come back (the game does that part). Rival guilds can
// fight on these floors too while the war is on, and the walls along the middle are down (world.json tw, sim.js setWar).
const EmberKeep = require("../../models/embervale/EmberKeep");
const { isAdmin } = require("./mod");
const merit = require("./warstats");
const WORLD = require("./world.json");

const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
// Test timings: EMBER_GW_FIRST_MS (first war this long after start), EMBER_GW_LEN_MS, EMBER_GW_EVERY_MS
const TEST_FIRST = num(process.env.EMBER_GW_FIRST_MS, 0);
const LEN_MS = num(process.env.EMBER_GW_LEN_MS, 15 * 60_000);
const EVERY_MS = num(process.env.EMBER_GW_EVERY_MS, 24 * 3600_000);
const CAPTURE_S = num(process.env.EMBER_GW_CAPTURE_S, 20);
const RUSH_MS = num(process.env.EMBER_GW_RUSH_MS, 3 * 60_000); // the last 3 minutes count double (a fifth of a shorter war)
const FRESH_FROM = Date.UTC(2026, 11, 23, 11, 0); // keeps won before the tower came (game v2.3.672) are cleared once
const FLAG_S = num(process.env.EMBER_GW_FLAG_S, Math.min(10, CAPTURE_S)); // seconds alone in the ring to take a floor's flag
const FLAG_PTS = { keep1: 10, keep2: 15, keep3: 20 }; // points a minute (the crystal: 60, and only the crystal doubles at the end)
const FLOORS = Object.keys(FLAG_PTS).filter((z) => WORLD.zones[z] && WORLD.zones[z].flag);
const START_HOUR_TH = 20; // 20:00 in Thailand (UTC+7)
// the ring around the crystal (world pixels; matches the game's Emberkeep map)
const KEEP = { zone: "keep", x: 22.5 * 32, y: 17.5 * 32, r: 4 * 32 };

const clean = (t, n) => String(t ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, n);
const bootAt = Date.now();

// the next war window [start, end) at or after t
function windowAt(t) {
  if (TEST_FIRST) {
    const first = bootAt + TEST_FIRST, k = Math.max(0, Math.floor((t - first) / EVERY_MS));
    const s = first + k * EVERY_MS;
    return t < s + LEN_MS ? { start: s, end: s + LEN_MS } : { start: s + EVERY_MS, end: s + EVERY_MS + LEN_MS };
  }
  const day = 86400_000, th = 7 * 3600_000;
  const local = t + th, dayStart = local - (local % day);
  let s = dayStart + START_HOUR_TH * 3600_000 - th;
  if (t >= s + LEN_MS) s += day;
  return { start: s, end: s + LEN_MS };
}

const wars = new Map();   // room -> { end, holder, capture: { id, s }, points: Map(id -> { name, emblem, pts }) }
const owners = new Map(); // room -> { guildId, name, emblem } (cache of ember_keeps)
const ended = new Map();  // room -> when its last war ended (so a war ended early is not restarted by the schedule)

async function ownerOf(room) {
  if (!owners.has(room)) {
    let k = await EmberKeep.findOne({ room }).lean();
    // (owner request) the guild war starts afresh with the tower: whoever won the keep before it holds it no longer
    if (k && k.guildId && !(k.since && k.since.getTime() >= FRESH_FROM)) { await EmberKeep.updateOne({ room, guildId: k.guildId }, { guildId: null }); k = null; }
    owners.set(room, k && k.guildId ? { guildId: k.guildId, name: k.name, emblem: k.emblem } : null);
  }
  return owners.get(room);
}

const roomOf = (s) => String(s.data.channel || "").split(":")[0];
function socketsIn(ns, room) { const out = []; for (const s of ns.sockets.values()) if (s.data.channel && roomOf(s) === room) out.push(s); return out; }

function stateOf(w, now) {
  const top = [...w.points.entries()].map(([id, p]) => ({ id, name: p.name, emblem: p.emblem, pts: p.pts })).sort((a, b) => b.pts - a.pts).slice(0, 5);
  const who = (id) => { const g = id && w.points.get(id); return g ? { id, name: g.name, emblem: g.emblem } : null; };
  const h = w.holder && w.points.get(w.holder);
  const c = w.capture && w.points.get(w.capture.id);
  return {
    // the flags of floors 1, 2, 3: h holder, c who is taking it (pct), x contested
    fl: FLOORS.map((z) => { const f = w.flags[z], g = f.capture && who(f.capture.id); return { h: who(f.holder), c: g ? { ...g, pct: Math.min(100, Math.round((f.capture.s / FLAG_S) * 100)) } : null, x: !!f.contested }; }),
    on: true, left: Math.max(0, Math.round((w.end - now) / 1000)),
    holder: h ? { id: w.holder, name: h.name, emblem: h.emblem } : null,
    capture: c ? { id: w.capture.id, name: c.name, pct: Math.min(100, Math.round((w.capture.s / CAPTURE_S) * 100)) } : null,
    contested: !!w.contested, rush: !!w.rush, top,
  };
}

async function finishWar(ns, room, w) {
  wars.delete(room); ended.set(room, Date.now());
  const best = [...w.points.entries()].sort((a, b) => b[1].pts - a[1].pts)[0];
  let owner = await ownerOf(room);
  if (best && best[1].pts > 0) {
    owner = { guildId: best[0], name: best[1].name, emblem: best[1].emblem };
    owners.set(room, owner);
    await EmberKeep.updateOne({ room }, { guildId: owner.guildId, name: owner.name, emblem: owner.emblem, points: best[1].pts, since: new Date() }, { upsert: true });
  }
  merit.finish(w, room, socketsIn(ns, room), owner, !!(best && best[1].pts > 0));
  const msg = { k: "end", owner, pts: best ? best[1].pts : 0, next: windowAt(Date.now() + 1000).start };
  for (const s of socketsIn(ns, room)) s.emit("gwAnnounce", msg);
}

// one second of one ring (the crystal, or a floor's flag). o: { holder, capture, contested }; true when it was just taken
function ringTick(w, o, here, seconds) {
  const inRing = new Set();
  for (const s of here) {
    const g = s.data.guild; inRing.add(g.id);
    if (!w.points.has(g.id)) w.points.set(g.id, { name: g.name, emblem: g.emblem, pts: 0 });
  }
  o.contested = inRing.size > 1;
  if (inRing.size === 1) {
    const [gid] = inRing;
    if (gid === o.holder) { o.capture = null; return false; }
    if (!o.capture || o.capture.id !== gid) o.capture = { id: gid, s: 0 };
    if (++o.capture.s >= seconds) { o.holder = gid; o.capture = null; return true; }
  } else if (inRing.size === 0 && o.capture) {
    o.capture.s = Math.max(0, o.capture.s - 1); // an abandoned capture slowly fades
    if (!o.capture.s) o.capture = null;
  }
  return false;
}

function tickRoom(ns, room, w, now) {
  const all = socketsIn(ns, room);
  // who stands in a ring: guild members who are alive
  const inside = (r, zone) => all.filter((s) => { const p = s.data.presence;
    return p && s.data.guild && p.z === zone && !p.d && Math.hypot((Number(p.x) || 0) - r.x, (Number(p.y) || 0) - r.y) <= r.r; });
  const top = inside(KEEP, KEEP.zone);
  for (const s of top) merit.ring(w, s);
  if (ringTick(w, w, top, CAPTURE_S)) { const g = w.points.get(w.holder); for (const s of all) s.emit("gwAnnounce", { k: "taken", name: g.name, emblem: g.emblem }); }
  FLOORS.forEach((z, i) => {
    const f = w.flags[z], here = inside(WORLD.zones[z].flag, z), taken = ringTick(w, f, here, FLAG_S);
    // merit for taking a flag or fighting over it, not for standing at one that is safely yours
    for (const s of here) if (taken || f.contested || (f.capture && f.capture.id === s.data.guild.id)) merit.ring(w, s);
    const g = f.holder && w.points.get(f.holder);
    if (taken) for (const s of all) s.emit("gwAnnounce", { k: "flag", f: i + 1, name: g.name, emblem: g.emblem });
    if (g) { g.part = (g.part || 0) + FLAG_PTS[z]; while (g.part >= 60) { g.part -= 60; g.pts++; } } // whole points only
  });
  if (!w.rush && w.end - now <= Math.min(RUSH_MS, (w.end - w.start) / 5)) {
    w.rush = true;
    for (const s of socketsIn(ns, room)) s.emit("gwAnnounce", { k: "rush", left: Math.max(0, Math.round((w.end - now) / 1000)) });
  }
  if (w.holder) w.points.get(w.holder).pts += w.rush ? 2 : 1;
  const st = stateOf(w, now);
  for (const s of socketsIn(ns, room)) s.emit("gwState", { ...st, me: merit.pointsOf(w, s) });
}

let ticking = false;
async function tick(ns) {
  if (ticking) return; ticking = true;
  try {
    const now = Date.now(), win = windowAt(now);
    const rooms = new Set();
    for (const s of ns.sockets.values()) if (s.data.channel) rooms.add(roomOf(s));
    for (const room of rooms) {
      let w = wars.get(room);
      if (!w && now >= win.start && now < win.end && !((ended.get(room) || 0) >= win.start)) w = await openWar(ns, room, win.end);
      if (!w) continue;
      if (now >= w.end) await finishWar(ns, room, w);
      else tickRoom(ns, room, w, now);
    }
    for (const [room, w] of wars) if (!rooms.has(room) && now >= w.end) wars.delete(room);
  } finally { ticking = false; }
}

async function openWar(ns, room, end) {
  const now = Date.now();
  const w = { id: `${room}-${now.toString(36)}`, start: now, end, rush: false, stats: new Map(), holder: null, capture: null, contested: false, points: new Map(), flags: Object.fromEntries(FLOORS.map((z) => [z, { holder: null, capture: null, contested: false }])) };
  wars.set(room, w);
  // last war's owner starts holding the crystal
  const o = await ownerOf(room);
  if (o) { w.holder = o.guildId; w.points.set(o.guildId, { name: o.name, emblem: o.emblem, pts: 0 }); }
  for (const s of socketsIn(ns, room)) s.emit("gwAnnounce", { k: "start", left: Math.round((w.end - now) / 1000), owner: o });
  return w;
}

function startGuildWar(ns) {
  setInterval(() => { tick(ns).catch(() => { /* never let the war clock break the game */ }); }, 1000).unref();
}

// tell a player about the keep: owner, next war, the war in progress
function attachGuildWar(socket, ns) {
  socket.on("gwInfo", async () => {
    try {
      if (!socket.data.channel) return;
      const room = roomOf(socket), now = Date.now(), w = wars.get(room);
      socket.emit("gwInfo", { owner: await ownerOf(room), next: windowAt(now).start, len: Math.round(LEN_MS / 1000), capture: CAPTURE_S, war: w ? { ...stateOf(w, now), me: merit.pointsOf(w, socket) } : null });
      merit.give(socket, room); // a result from a war that ended while they were away
    } catch { /* ignore */ }
  });
  const on = (ev, fn) => socket.on(ev, (msg) => { try { if (socket.data.channel) fn(roomOf(socket), msg && typeof msg === "object" ? msg : {}); } catch { /* ignore */ } });
  on("gwKo", (room) => merit.knockout(wars.get(room), ns, socket));
  on("gwHealed", (room, msg) => merit.healed(wars.get(room), ns, socket, msg));
  on("gwGot", (room, msg) => merit.got(socket, room, String(msg.id || "")));
}

// socket.js: is a war on for region `key` ("room:channel|zone")? Its monsters then walk the war map
const warOn = (key) => wars.has(String(key).split("|")[0].split(":")[0]);
// pvp.js: where rival guilds may fight during a war
const warZone = (z) => z === KEEP.zone || FLOORS.includes(z);

// socket.js: a monster died in region `key` ("room:channel|zone")
function warMonster(ns, key, zone, m, dmg) {
  const channel = String(key).split("|")[0], w = wars.get(channel.split(":")[0]);
  if (w) merit.monsterDown(w, [...ns.sockets.values()].filter((s) => s.data.channel === channel), zone, m, dmg);
}

// admins can open a war now (for an event, or to test) or end the current one early
function attachGuildWarAdmin(socket, ns) {
  socket.on("gwAdmin", async (msg) => {
    try {
      if (!isAdmin(socket) || !socket.data.channel || !msg || typeof msg !== "object") return;
      const room = roomOf(socket), w = wars.get(room);
      if (msg.act === "start" && !w) {
        const mins = Math.max(1, Math.min(60, Math.floor(Number(msg.minutes) || 15)));
        await openWar(ns, room, Date.now() + mins * 60_000);
      } else if (msg.act === "end" && w) w.end = Date.now();
    } catch { /* ignore */ }
  });
}

module.exports = { attachGuildWarAdmin, startGuildWar, attachGuildWar, warMonster, warOn, warZone, KEEP, _gw: { wars, owners, windowAt } };
