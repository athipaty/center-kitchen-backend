// Monsters attack Hearthvale (game v2.3.733): three times a day everyone in a channel can defend the town together, in a
// copy of it (the region "siege") so shops and talk in the real one go on. Four waves come in through the town's gates
// for the Heart over the fountain, then a boss.
//
//   game -> server   siegeInfo {}, siegeJoin {}, siegeLeave {}
//   server -> game   siegeNews {k: open|on|over, ms, n, next}, siegeGo {base}, siegeWave {...}, siegeHud {...}, siegeEnd {...}, siegeErr {k}
//
// Heroes of every level fight side by side: each game shows the monsters at its own hero's level (base, sent with
// siegeGo), and a hit counts here as a share of a typical monster of that level. One "unit" is such a monster's HP.
// The chest is delivered like the Spire's (EmberSpire.pend, answered with spireGot), once per invasion and account.
const EmberSpire = require("../../models/embervale/EmberSpire");
const { ZoneSim, MOBS } = require("./sim");
const { heroOf, book } = require("./spire");

const MIN_LV = 10, WAVES = 5, OPEN_MS = 5 * 60_000, LATE_MS = 3 * 60_000, WAVE_S = 75, BOSS_S = 180, REST_S = 7;
const TIMES = [12 * 60 + 30, 18 * 60 + 30, 21 * 60]; // Thai time, minutes after midnight; the guild war is at 20:00
const T = 32, HX = 20 * T, HY = 15 * T;              // the Heart, over the fountain
const GATES = [[2.5, 14.5], [20, 1.8], [36, 14.5], [20, 30]];
const TIERS = [["gold", 1000], ["silver", 600], ["bronze", 1]];
const PT_UNIT = 42;                                  // points for one unit of damage
const DPS = 0.1;                                     // units a second one ordinary hero deals
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/* ---- when: the invasion that is open or on now, or the next one ---- */
const DAY = 86400e3, TH = 7 * 3600e3;
const FIRST = Number(process.env.EMBER_SIEGE_FIRST_MS) || 0, BOOT = Date.now(); // tests: one invasion this long after the start
function slotAt(now) {
  if (FIRST) return { at: BOOT + FIRST, id: "t" + BOOT };
  const d0 = Math.floor((now + TH) / DAY) * DAY - TH;
  for (let d = 0; d < 2; d++) for (const m of TIMES) { const at = d0 + d * DAY + m * 60_000; if (at + LATE_MS > now) return { at, id: new Date(at + TH).toISOString().slice(0, 13) }; }
  return { at: d0 + DAY + TIMES[0] * 60_000, id: "x" };
}

/* ---- a typical monster of a level: what one unit means to a hero of that level ---- */
const NORMAL = Object.values(MOBS).filter((m) => !m.boss && !m.world);
const mid = (a) => { const s = a.sort((x, y) => x - y); return s[s.length >> 1]; };
const baseOf = (lv) => {
  const L = Math.min(97, lv), l = [...NORMAL].sort((a, b) => Math.abs(a.lv - L) - Math.abs(b.lv - L)).slice(0, 9), o = { lv };
  for (const k of ["hp", "atk", "def", "flee", "hit"]) o[k] = Math.round(mid(l.map((m) => Number(m[k]) || 0)));
  return o;
};
const KINDS = Object.entries(MOBS).filter(([, m]) => !m.boss && !m.world && m.spd >= 45 && m.size <= 26).map(([id, m]) => ({ id, ...m }));
const BOSSES = Object.entries(MOBS).filter(([id, m]) => m.boss && !m.world && id !== "gatewarden" && m.spd >= 40).map(([id]) => id);
const pick = (a) => a[Math.floor(Math.random() * a.length)];

/* ---- the battle ---- */
class SiegeSim extends ZoneSim {
  constructor() {
    super("siege"); this.wade = false; this.members = new Map(); // account -> member
    this.heart = 1; this.state = "lobby"; this.w = 0; this.endAt = 0; this.waveNo = 0; this.n = 1; this.dps = DPS; this.boss = null; this.result = null; this.lastBoss = "";
  }
  byId(id) { for (const m of this.members.values()) if (m.id === id && m.on) return m; return null; }
  here() { let n = 0; for (const m of this.members.values()) if (m.on) n++; return n; }

  startWave() {
    const n = this.n = Math.max(1, this.here()); this.w++; this.state = "wave"; this.waveNo++; this.boss = null;
    const last = this.w === WAVES, want = last ? 66 : 28 + this.w * 3, total = this.dps * n * want; // what this group should need that long for
    const plan = [];
    if (last) {
      let b = pick(BOSSES); this.lastBoss = b;
      plan.push({ t: b, u: total * 0.8, b: 1, a: 1.3 });
      const k = pick(KINDS), c = Math.min(8, 3 + n); for (let i = 0; i < c; i++) plan.push({ t: k.id, u: total * 0.2 / c, a: 0.7 });
    } else {
      const ks = [pick(KINDS), pick(KINDS), pick(KINDS)], c = Math.min(20, 6 + n * 2 + (this.w > 2 ? 2 : 0));
      for (let i = 0; i < c; i++) plan.push({ t: ks[i % 3].id, u: total / c, a: 0.7 });
    }
    // the first wave comes through one gate, the next through two, and so on
    const g0 = Math.floor(Math.random() * 4), gates = Array.from({ length: last ? 4 : Math.min(4, this.w) }, (_, i) => (g0 + i) % 4);
    const small = plan.length - (last ? 1 : 0);
    this.mobs = plan.map((s, i) => {
      const [gx, gy] = GATES[s.b ? gates[0] : gates[i % gates.length]], d = { ...MOBS[s.t], hp: Math.max(0.05, s.u), aggro: true, night: false, calls: false, pack: false, drops: [], sigChance: 0 };
      let x = gx * T, y = gy * T;
      for (let k = 0; k < 12; k++) { const a = Math.random() * 6.28, r = Math.random() * 70, qx = gx * T + Math.cos(a) * r, qy = gy * T + Math.sin(a) * r; if (this.canStand(qx, qy, 11)) { x = qx; y = qy; break; } }
      const m = { type: s.t, idx: i, d, x, y, sx: x, sy: y, hp: d.hp, calls: 0, sum: 9, state: "idle", atkT: 0, wT: 99, tx: null, ty: null, face: 1, dead: false, slowUntil: 0, ail: null, ailUntil: 0, moving: false,
        slamT: this.now + 9, slamAt: 0, zoneT: this.now + 9, sigT: this.now + 12, stunUntil: 0, dmg: new Map(), pty: new Map(), respawnAt: 1e12, elite: 0, wake: this.now + 2 + (s.b ? 0 : Math.floor(i / 3) * 2.2),
        am: s.a, hurt: (s.b ? 0.006 : 0.003 * 9 / small) * (n === 1 ? 0.55 : n === 2 ? 0.8 : 1) };
      if (s.b) this.boss = m; return m;
    });
    this.base = this.mobs.length; this.dealt = 0; this.t0 = this.now; this.endAt = this.now + (last ? BOSS_S : WAVE_S); this.fresh = true;
  }
  waveMsg() { return { w: this.w, of: WAVES, no: this.waveNo, mobs: this.mobs.map((m) => ({ t: m.type, u: Math.round(m.d.hp * 1000) / 1000, a: m.am, ...(m === this.boss ? { b: 1 } : {}) })) }; }

  spawn(type, m) { return m || super.spawn(type, m); }
  summon() { return []; }
  kill(m) { m.dead = true; m.hp = 0; m.slamAt = 0; m.mv = null; m.dmg = new Map(); m.pty = new Map(); m.respawnAt = 1e12; }
  // a hit is worth its share of a typical monster at the hitter's own level
  hit(p, h) {
    const me = this.byId(p.id), m = this.mobs[Math.floor(Number(h.m))]; if (!me || this.state !== "wave" || !m || m.dead || this.now < m.wake) return;
    const u = Math.min(1.2, (Number(h.d) || 0) / me.base.hp), hp0 = m.hp; if (!(u > 0) && !h.sk && !h.sl) return;
    // super.hit works in whole numbers: give it the hit in thousandths, then take the real share
    m.hp = 1e9; super.hit({ ...p, lv: 99 }, { ...h, d: u > 0 ? 1 : 0 }); const landed = m.hp < 1e9; m.hp = hp0; m.dmg = new Map(); m.pty = new Map();
    if (!landed || !(u > 0)) return;
    const real = Math.min(u, hp0); m.hp = hp0 - u; m.by = me.id; m.byAt = this.now;
    me.dmg += real; me.pts += real * PT_UNIT; me.seen = this.now; this.dealt += real;
    if (m.hp <= 1e-6) this.kill(m);
  }
  event(k, m, extra) {
    if (k === "a" && extra) {
      if (extra.t === "heart") this.heart -= m.hurt;
      else { const me = this.byId(extra.t); if (me && this.now - (me.seen || -99) < 12 && this.now >= (me.tkAt || 0)) { me.tkAt = this.now + 0.9; me.pts += 1; } } // it swings at you and not at the Heart
    }
    super.event(k, m, extra);
  }
  updateMob(m, dt, P) {
    if (m.dead || this.now < m.wake || this.state !== "wave") return;
    if (m.state !== "chase") m.state = "chase"; m.sx = m.x; m.sy = m.y; m.calmT = this.now;
    // it is after the Heart, but turns on whoever hits it or stands in its way
    let tg = null, bd = 1e9;
    for (const p of P) { const q = Math.hypot(p.x - m.x, p.y - m.y); if ((q < 105 || (m.by === p.id && this.now - m.byAt < 4 && q < 420)) && q < bd) { bd = q; tg = p; } }
    if (!tg) { const dx = m.x - HX, dy = m.y - HY, n = Math.max(Math.abs(dx), Math.abs(dy)) || 1; tg = { id: "heart", x: HX + dx / n * 76, y: HY + dy / n * 76 }; }
    super.updateMob(m, dt, [tg]);
    if (m.state === "return" || m.state === "idle") m.state = "chase";
  }
  left() { let n = 0; for (const m of this.mobs) if (!m.dead) n++; return n; }

  tick(dt, players) {
    const here = players.filter((p) => this.byId(p.id)); super.tick(dt, here);
    if (this.state === "wave") {
      // standing with the defenders counts too
      if (this.now >= (this.ptAt || 0)) { this.ptAt = this.now + 1; for (const p of here) if (!p.dead && !p.away && Math.hypot(p.x - HX, p.y - HY) < 420) { const me = this.byId(p.id); if (this.now - (me.seen || -99) < 12) me.pts += 1; } }
      const left = this.left(), last = this.w === WAVES;
      if (this.heart <= 0) { this.heart = 0; return this.finish(false); }
      if (last && this.boss.dead) return this.finish(true);
      if (!left || this.now >= this.endAt) {
        if (last) return this.finish(false);
        for (const m of this.mobs) if (!m.dead) { this.heart -= 0.03; this.kill(m); } // the ones nobody stopped get through
        if (this.heart <= 0) { this.heart = 0; return this.finish(false); }
        // the next wave is measured against what this group really does (half way, so it never runs off)
        const took = Math.max(8, this.now - this.t0 - 5), real = this.dealt / took / this.n;
        this.dps = clamp(Math.sqrt(this.dps * Math.max(0.02, real)), DPS * 0.45, DPS * 5);
        this.state = "rest"; this.endAt = this.now + REST_S;
      }
    } else if (this.state === "rest" && this.now >= this.endAt) this.startWave();
  }
  finish(win) { this.state = "end"; this.result = { win }; for (const m of this.mobs) if (!m.dead) this.kill(m); }
}

/* ---- the chest ---- */
const tierOf = (pts, win) => (pts < 1 ? null : win ? TIERS.find(([, p]) => pts >= p)[0] : "bronze");
function chestOf(tier, boss, rand = Math.random) {
  const n = tier === "gold" ? 2 : 1, out = [{ id: "glintstone", n }, { id: "emberore", n }];
  if (tier === "gold" || (tier === "silver" && rand() < 0.35)) out.push({ id: "gearbox", n: 1 });
  if (tier === "gold") { if (rand() < 0.2) out.push({ id: "sigilbox", n: 1 }); if (rand() < 0.05 && MOBS[boss]) out.push({ id: boss + "_sig", n: 1 }); }
  return out;
}
async function payChest(acct, eid, tier, boss) {
  if (!tier) return null;
  await book(acct);
  const items = chestOf(tier, boss).map((x, i) => ({ r: `s${eid}.${i}`.slice(0, 24), ...x }));
  const u = await EmberSpire.updateOne({ acct, sg: { $ne: eid } }, { $set: { sg: eid }, $push: { pend: { $each: items } } });
  return u.modifiedCount ? items : null;
}

/* ---- one battle per channel ---- */
const fights = new Map(); // channel -> { ch, id, at, sim, s }
let NS = null, SIMS = null, CHANNELS = null;
const roomOf = (ch) => `${ch}|siege`;
const news = (f, k, extra) => ({ k, ms: Math.max(0, f.at - Date.now()), n: f.sim.here(), ...extra });
const nextAt = (now) => { const s = slotAt(now); return s.at; };
function open(ch, slot) {
  const f = { ch, id: slot.id, at: slot.at, sim: new SiegeSim(), said: -1 }; f.s = { sim: f.sim, zone: "siege", idle: 0 };
  fights.set(ch, f); NS.to(ch).emit("siegeNews", news(f, "open")); return f;
}
function close(f) { if (fights.get(f.ch) === f) fights.delete(f.ch); if (SIMS.get(roomOf(f.ch)) === f.s) SIMS.delete(roomOf(f.ch)); }
const doneId = new Map(); // channel -> the last invasion it saw
async function settle(f) {
  const sim = f.sim, win = sim.result.win, all = [...sim.members.values()].filter((m) => m.pts >= 1).sort((a, b) => b.pts - a.pts);
  const top = all.slice(0, 5).map((m) => ({ n: m.name, c: m.cls, l: m.lv, p: Math.round(m.pts) }));
  NS.to(f.ch).emit("siegeNews", { k: "over", win: win ? 1 : 0, n: all.length, next: nextAt(Date.now()) - Date.now() });
  await Promise.all(all.map(async (m, i) => {
    let items = null; const tier = tierOf(m.pts, win); try { items = await payChest(m.acct, f.id, tier, sim.lastBoss); } catch { /* the chest is lost, the fight is not */ }
    const s = NS.sockets.get(m.sid); if (s && m.on) s.emit("siegeEnd", { win: win ? 1 : 0, heart: sim.heart, n: all.length, rank: i + 1, pts: Math.round(m.pts), tier, top, items: items || [], boss: sim.lastBoss });
  }));
}
function tickFights(now = Date.now()) {
  const slot = slotAt(now);
  for (const ch of CHANNELS.keys()) if (!fights.has(ch) && doneId.get(ch) !== slot.id && now >= slot.at - OPEN_MS && now < slot.at + LATE_MS) { doneId.set(ch, slot.id); open(ch, slot); }
  for (const f of [...fights.values()]) {
    const sim = f.sim;
    for (const m of sim.members.values()) if (m.on) { const s = NS.sockets.get(m.sid); if (!s || s.data.channel !== f.ch) { m.on = false; m.lostAt = now; } }
    const n = sim.here();
    // everybody left the channel: before the start it opens again when somebody is back; a battle waits for them a while (below)
    if (sim.state === "lobby" && !CHANNELS.has(f.ch)) { close(f); doneId.delete(f.ch); continue; }
    if (sim.state === "lobby") {
      if (n) SIMS.set(roomOf(f.ch), f.s);
      if (now >= f.at && n) { sim.startWave(); NS.to(f.ch).emit("siegeNews", news(f, "on")); }
      else if (now >= f.at + LATE_MS) { NS.to(f.ch).emit("siegeNews", { k: "over", none: 1, next: nextAt(now) - now }); close(f); continue; }
      else if (n !== f.said) { f.said = n; NS.to(f.ch).emit("siegeNews", news(f, now >= f.at ? "on" : "open")); }
    } else {
      SIMS.set(roomOf(f.ch), f.s); f.s.idle = 0;
      f.empty = n ? 0 : (f.empty || now);
      if (f.empty && now - f.empty > 45_000 && sim.state !== "end") sim.finish(false);
    }
    if (sim.fresh) { sim.fresh = false; f.s.forceFull = true; for (const m of sim.members.values()) if (m.on) NS.sockets.get(m.sid)?.emit("siegeWave", sim.waveMsg()); }
    if (sim.state === "end" && !f.paid) { f.paid = true; settle(f).catch(() => {}); setTimeout(() => close(f), 3000).unref?.(); }
    for (const m of sim.members.values()) if (m.on) NS.sockets.get(m.sid)?.emit("siegeHud", { st: sim.state, w: sim.w, of: WAVES, h: Math.round(sim.heart * 1000) / 1000, left: sim.state === "wave" ? sim.left() : 0, n,
      ms: sim.state === "lobby" ? Math.max(0, f.at - now) : Math.max(0, Math.round((sim.endAt - sim.now) * 1000)), pts: Math.round(m.pts) });
  }
}

function attachSiege(socket) {
  const err = (k) => socket.emit("siegeErr", { k });
  const on = (ev, f) => socket.on(ev, (m) => { Promise.resolve().then(() => f(m && typeof m === "object" ? m : {})).catch(() => {}); });
  const mine = () => { const f = fights.get(socket.data.channel), m = f && f.sim.members.get(socket.data.username); return m && m.sid === socket.id ? { f, m } : null; };
  let last = 0; const slow = (ms) => { const n = Date.now(); if (n - last < ms) return true; last = n; return false; };
  on("siegeInfo", () => {
    if (slow(300)) return; const f = fights.get(socket.data.channel), now = Date.now();
    socket.emit("siegeNews", f && f.sim.state !== "end" ? news(f, now >= f.at ? "on" : "open", { q: 1 }) : { k: "none", q: 1, next: nextAt(now) - now });
  });
  on("siegeJoin", async () => {
    const acct = socket.data.username; if (!acct) return err("login"); if (socket.data.sgBusy) return; socket.data.sgBusy = true;
    try {
      const f = fights.get(socket.data.channel); if (!f || f.sim.state === "end") return err("over");
      let m = f.sim.members.get(acct); const hero = await heroOf(socket); if (!hero) return err("save"); if (hero.lv < MIN_LV) return err("level");
      if (fights.get(socket.data.channel) !== f || f.sim.state === "end") return err("over");
      if (!m) { m = { acct, pts: 0, dmg: 0, spSeen: 0 }; f.sim.members.set(acct, m); }
      if (m.on && m.sid !== socket.id) NS.sockets.get(m.sid)?.emit("siegeErr", { k: "other" });
      Object.assign(m, { sid: socket.id, on: true, id: clean(socket.data.presence?.id || socket.id, 16), name: hero.name, cls: hero.cls, lv: hero.lv, base: baseOf(hero.lv) });
      SIMS.set(roomOf(f.ch), f.s);
      socket.emit("siegeGo", { base: m.base, ms: Math.max(0, f.at - Date.now()) }); if (f.sim.w) { socket.emit("siegeWave", f.sim.waveMsg()); f.s.forceFull = true; }
    } finally { socket.data.sgBusy = false; }
  });
  on("siegeLeave", () => { const x = mine(); if (x) x.m.on = false; });
  // helping others (heals, shields, reviving) earns points: the same small list the game already shows to them
  socket.on("presence", (msg) => { try {
    if (!msg || !Array.isArray(msg.sp) || socket.data.zone !== "siege") return; const x = mine(); if (!x || x.f.sim.state !== "wave") return;
    const now = x.f.sim.now; for (const s of msg.sp.slice(-12)) { const i = Number(s && s.i); if (!(i > x.m.spSeen)) continue; x.m.spSeen = i; if (now >= (x.m.spAt || 0) && x.f.sim.byId(String(s.to))) { x.m.spAt = now + 0.9; x.m.pts += 8; x.m.seen = now; } }
  } catch { /* ignore */ } });
}
const clean = (t, n) => String(t ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, n);
function startSiege(ns, sims, channels) { NS = ns; SIMS = sims; CHANNELS = channels; setInterval(() => { try { tickFights(); } catch { /* never let one fight stop the next */ } }, 500).unref(); }

module.exports = { startSiege, attachSiege, SiegeSim, slotAt, baseOf, chestOf, payChest, tierOf, KINDS, BOSSES, _fights: fights };
