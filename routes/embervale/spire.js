// The Sigil Spire (game v2.3.727): a solo challenge tower. Each climber gets a private room; the server picks and runs
// the monsters, keeps the clock, says when a floor is cleared, and alone keeps the coins, the shop prices and the ranks.
//
// (game v2.3.830) floors with another task than "defeat them all", a curse you may take for more coins and drops, and a rule
// that changes every week. Only a game that says v: 2 when it starts gets tasks and curses; the week's rule is for everyone.
//
//   game -> server   spireInfo {}, spireStart {from, v}, spirePick {k, c}, spireLeave {}, spireDown {}, spireBuy {id, r}, spireGot {r}
//   server -> game   spireInfo {...}, spireFloor {...}, spireClear {...}, spireEnd {...}, spireBought {...}, spireErr {k}, spireTask {hold, ms}
//
// The monsters travel as ordinary "mobs" messages for the zone "spire", so the game shows them like any others, and hits
// arrive in the player's normal updates (socket.js hands them to spireHits).
const EmberAccount = require("../../models/embervale/EmberAccount");
const EmberSpire = require("../../models/embervale/EmberSpire");
const { ZoneSim, MOBS } = require("./sim");

const MIN_LV = 30, WEEK_COINS = 100, COIN = 2, COIN_BOSS = 10, BOSS_EVERY = 5, MAX_FLOOR = 200;
const FLOOR_MS = 90_000, BOSS_MS = 120_000, INTRO_MS = 2500, PICK_MS = 30_000, BACK_MS = 45_000, TICK_MS = 100;

/* ---- the shop: the only place that knows a price (the game shows this list) ---- */
const SHOP = {};
const put = (ids, c, extra) => { for (const id of ids.split(" ")) SHOP[id] = { c, ...extra }; };
put("glintstone emberore", 8); put("sigilbox", 40);
put("aurelblade aurelaxe aureldagger aurelbow aurelmace aurelstaff aurelplate aurelmantle", 30);
put("stormblade stormaxe stormdirk stormbow stormmace stormstaff stormplate stormrobe", 50);
put("starblade staraxe stardirk starbow starmace starstaff starplate starrobe", 80);
put("geodebulwark mirefang", 200, { b: 1 });                                  // boss relics: bound, they cannot be sold on
put("hrimspire hollowblade krakenmaw", 300, { b: 1 });

/* ---- blessings: k -> how many times it can be taken in one run ---- */
const BLESS = { fury: 5, leech: 3, shield: 3, swift: 2, vital: 4, keen: 4, guard: 3, focus: 2, time: 3, blast: 3, storm: 3, blades: 3 };

/* ---- the week begins on Monday, Thai time ---- */
const weekOf = (ms = Date.now()) => { const d = new Date(ms + 7 * 3600e3), back = (d.getUTCDay() + 6) % 7; return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back)).toISOString().slice(0, 10); };
const lastWeek = (w) => new Date(Date.parse(w) - 7 * 86400e3).toISOString().slice(0, 10);
const weekEnds = (w) => Date.parse(w) + 7 * 86400e3 - 7 * 3600e3;

/* ---- what stands on a floor ---- */
const NORMAL = Object.entries(MOBS).filter(([, m]) => !m.boss && !m.world).map(([id, m]) => ({ id, ...m }));
const BOSSES = Object.entries(MOBS).filter(([id, m]) => m.boss && !m.world && id !== "gatewarden").map(([id, m]) => ({ id, ...m }));
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const near = (list, lv, n) => [...list].sort((a, b) => Math.abs(a.lv - lv) - Math.abs(b.lv - lv)).slice(0, n);
const typical = (lv) => { const l = near(NORMAL, Math.min(lv, 97), 9); return { hp: median(l.map((m) => m.hp)), atk: median(l.map((m) => m.atk)) }; };
const pickOf = (a, rand) => a[Math.floor(rand() * a.length)];
const isBoss = (f) => f % BOSS_EVERY === 0;

// base: the hero's level when the run began. Floor 1 is five levels below it; each floor is one level higher; past the
// highest monsters (Lv 97) they keep growing by HP and, more slowly, by how hard they hit.
// (game v2.3.732) floors between the bosses can be special: "horde" (many weak ones at once), "champ" (one champion with
// better drops) and "loot" (30 seconds in a treasure room; running out of time there is not a defeat).
// "x" is how much better a monster's drops are, on top of its share of its full HP: a monster at 40% HP drops 40% as often,
// so the soft first floors are no better to hunt on than the open world.
const LOOT_MS = 30_000;
const kindOf = (floor, rand, v = 1) => {
  if (floor < 2 || isBoss(floor)) return ""; const r = rand();
  if (v < 2) return r < 0.2 ? "horde" : r < 0.36 ? "champ" : r < 0.46 ? "loot" : "";
  return r < 0.13 ? "horde" : r < 0.25 ? "champ" : r < 0.35 ? "loot" : r < 0.46 ? "last" : r < 0.57 ? "hold" : r < 0.68 ? "mark" : "";
};
// the tasks: "last" stay alive for 30 seconds, "hold" stand in the ring for 15 seconds, "mark" only the marked one has to fall.
// Defeating every monster always clears a floor too
const LAST_MS = 30_000, HOLD_MS = 15_000, HOLD_R = 88;
// a curse, by choice, until the next boss has fallen: coins x2 (the week's most stays the same) and drops x1.5.
// frail (the hero's HP -25%) and traps (twice as many) are the game's own doing
const CURSES = ["frail", "brute", "tough", "rush", "traps"];
// the week's rule, the same for everybody; "storm" (traps on every floor) is the game's own doing
const RULES = ["swarm", "giants", "hurry", "storm", "lucky", "gift"];
const ruleOf = (week) => RULES[((Math.round(Date.parse(week) / (7 * 86400e3)) % RULES.length) + RULES.length) % RULES.length];
function floorPlan(base, floor, rand = Math.random, kind = kindOf(floor, rand), { rule = "", curse = "" } = {}) {
  const lv = Math.max(12, base - 6 + floor), over = Math.max(0, lv - 97), gH = 1.08 ** over, gA = 1.03 ** over;
  // the first floors are a warm-up: monsters start at 40% of their HP and half their attack, and are their full selves from floor 20
  const t20 = Math.min(1, (floor - 1) / 19), sH = 0.4 + 0.6 * t20, sA = 0.5 + 0.5 * t20;
  const pool = near(NORMAL, Math.min(lv, 97), 8), kinds = [], out = [];
  while (kinds.length < 3) { const m = pickOf(pool, rand); if (!kinds.includes(m)) kinds.push(m); }
  const one = (m, h = 1, a = 1, x = 1) => ({ t: m.id, l: lv, h: Math.max(1, Math.round(m.hp * gH * sH * h)), a: Math.round(m.atk * gA * sA * a), x: Math.round(sH * h * x * 1000) / 1000 });
  if (isBoss(floor)) {
    // region bosses are made for parties with minutes to spare: here one is measured against the monsters of its level
    const b = pickOf(near(BOSSES, Math.min(lv, 97), 3), rand), t = typical(lv);
    out.push({ t: b.id, l: lv, h: Math.round(t.hp * 10 * gH * sH), a: Math.round(t.atk * 1.4 * gA * sA), b: 1 });
    for (let k = 0; k < 4; k++) out.push(one(kinds[k % 2]));
  } else if (kind === "horde") for (let k = 0; k < 14; k++) out.push(one(kinds[k % 3], 0.45, 0.6));
  else if (kind === "loot") for (let k = 0; k < 10; k++) out.push(one(kinds[k % 3], 0.2, 0.3, 8));
  else if (kind === "champ") { out.push({ ...one(kinds[0], 4, 1.4, 1.5), c: 1 }); for (let k = 0; k < 4; k++) out.push(one(kinds[1 + (k % 2)])); }
  else if (kind === "last") for (let k = 0; k < 11; k++) out.push(one(kinds[k % 3], 0.9, 0.75));
  else if (kind === "hold") for (let k = 0; k < 8; k++) out.push(one(kinds[k % 3], 0.9, 0.85));
  else if (kind === "mark") for (let k = 0; k < 9; k++) out.push(k ? one(kinds[k % 3]) : { ...one(kinds[0], 1.8, 1), mk: 1 });
  else { const n = Math.min(10, 6 + Math.floor(floor / 8)); for (let k = 0; k < n; k++) out.push(one(kinds[k % 3])); }
  const plan = { floor, lv, boss: isBoss(floor), kind, ms: isBoss(floor) ? BOSS_MS : kind === "loot" ? LOOT_MS : kind === "last" ? LAST_MS : FLOOR_MS, mobs: out };
  const all = (h, a, x) => { for (const m of out) { m.h = Math.max(1, Math.round(m.h * h)); m.a = Math.round(m.a * a); if (m.x) m.x = Math.round(m.x * x * 1000) / 1000; } }; // x follows h, or easy kills would drop more
  if (rule === "swarm" && !plan.boss) { all(0.7, 1, 0.7); const n = out.length; for (let k = 0; k < 4; k++) { const { mk, c, ...m } = out[1 + (k % (n - 1))]; out.push({ ...m }); } }
  if (rule === "giants" && !plan.boss) { all(1.5, 1, 1.5); if (!kind) out.length -= 2; }
  if (rule === "lucky") all(1, 1.1, 1.3);
  if (rule === "gift") all(1.1, 1, 1.1);
  if (rule === "hurry" && !["loot", "last"].includes(kind)) plan.ms -= 15_000;
  if (curse) all(curse === "tough" ? 1.4 : 1, curse === "brute" ? 1.25 : 1, 1.5);
  if (curse === "rush" && !["loot", "last"].includes(kind)) plan.ms = Math.round(plan.ms * 0.75);
  return plan;
}
const coinsFor = (floor) => (isBoss(floor) ? COIN_BOSS : COIN);
const startFloors = (best) => { const cp = Math.floor((best || 0) / BOSS_EVERY) * BOSS_EVERY; return cp ? [1, cp + 1] : [1]; };

/* ---- a floor's monsters: the ordinary region simulation in a closed room ---- */
class SpireSim extends ZoneSim {
  constructor(plan) {
    super("spire"); // the region has no monsters of its own
    const { w, h } = this.Z, T = 32, cx = (w / 2) * T, cy = (h / 2) * T;
    this.wade = false;
    this.mobs = plan.mobs.map((s, i) => {
      const b = MOBS[s.t], d = { ...b, lv: s.l, hp: s.h, atk: s.a, aggro: true, night: false, calls: false, pack: false, drops: s.b ? [] : (b.drops || []).map(([i, c]) => [i, Math.min(0.95, c * s.x)]), sigChance: s.b ? 0 : (b.sigChance || 0) * s.x };
      const n = plan.mobs.length, a = s.b ? -Math.PI * 0.75 : -Math.PI * (0.75 + 1.05 * ((i + 0.5) / n - 0.5)), r = s.b ? 120 : 190 + (i % 2) * 40;
      let x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
      if (!this.canStand(x, y, 11)) { x = cx; y = cy; }
      return { type: s.t, idx: i, d, x, y, sx: x, sy: y, hp: d.hp, calls: 0, state: "idle", atkT: 0, wT: 99, tx: null, ty: null, face: 1, dead: false, slowUntil: 0, ail: null, ailUntil: 0, moving: false,
        slamT: 7, slamAt: 0, zoneT: 6, sigT: 9, stunUntil: 0, dmg: new Map(), pty: new Map(), respawnAt: 1e12, elite: 0, wake: 2.6 + (s.b ? 0 : i * (plan.boss ? 4 : plan.kind === "horde" ? 0.25 : plan.kind === "last" ? 0.6 : 1.4)) }; // they come a few at a time
    });
    this.base = this.mobs.length;
    // the ring of a "hold" floor: somewhere on the open floor, not in the middle
    if (plan.kind === "hold") for (let k = 0; k < 40 && !this.ring; k++) { const a = Math.random() * 7, x = cx + Math.cos(a) * 110, y = cy + Math.sin(a) * 110; if (this.canStand(x, y, 11)) this.ring = [Math.round(x), Math.round(y)]; }
    if (plan.kind === "hold" && !this.ring) this.ring = [cx, cy];
  }
  summon() { return []; }
  spawn(type, m) { return m || super.spawn(type, m); }
  kill(m) { m.mv = null; m.world = false; super.kill(m); m.respawnAt = 1e12; } // the ordinary drops, rolled here
  hit(p, h) { if (this.now < INTRO_MS / 1000) return; const d = { ...h }; delete d.mx; super.hit(p, d); }
  updateMob(m, dt, T) {
    if (m.dead || this.now < INTRO_MS / 1000) return;
    if (T.length && this.now >= m.wake && m.state !== "chase") m.state = "chase"; // nobody gives up or walks home in here
    m.sx = m.x; m.sy = m.y;
    super.updateMob(m, dt, T);
    if (m.state === "return") m.state = "chase";
  }
  left() { let n = 0; for (const m of this.mobs) if (!m.dead) n++; return n; }
}

/* ---- the books ---- */
const heroKey = (n) => Buffer.from(String(n)).toString("hex").slice(0, 96); // names may hold dots and dollar signs
const idxDup = (e) => e && e.code === 11000;
async function book(acct, now = Date.now()) {
  const w = weekOf(now);
  for (let k = 0; k < 3; k++) {
    let d = await EmberSpire.findOne({ acct }).lean();
    if (!d) { try { await EmberSpire.create({ acct, week: w }); } catch (e) { if (!idxDup(e)) throw e; } continue; }
    if (d.week === w) return d;
    const prev = d.best > 0 ? { week: d.week, best: d.best, lv: d.bestLv, name: d.bestName, at: d.bestAt } : d.prev;
    await EmberSpire.updateOne({ acct, week: d.week }, { $set: { week: w, got: 0, fl: [], best: 0, bestLv: 0, bestName: "", bestCls: "", bestAt: 0, prev } });
  }
  return EmberSpire.findOne({ acct }).lean();
}
// a cleared floor: coins the first time each week (up to the cap), the week's best, the hero's best ever
async function payFloor(acct, floor, hero, now = Date.now(), times = 1) {
  const d = await book(acct, now), c = Math.max(0, Math.min(coinsFor(floor) * times, WEEK_COINS - d.got));
  const u = await EmberSpire.updateOne({ acct, week: d.week, got: d.got, fl: { $ne: floor } }, { $push: { fl: floor }, $inc: { got: c, coins: c } });
  if (floor > d.best) await EmberSpire.updateOne({ acct, week: d.week, best: { $lt: floor } }, { $set: { best: floor, bestLv: hero.lv, bestName: hero.name, bestCls: hero.cls, bestAt: now } });
  await EmberSpire.updateOne({ acct }, { $max: { ["heroes." + heroKey(hero.name)]: floor } });
  return { coins: u.modifiedCount ? c : 0, got: d.got + (u.modifiedCount ? c : 0) };
}
/* ---- a boss floor's chest: the first time each day (Thai time), for floors 5 to 50 ---- */
const CHEST_MAX = 50, RELICS = ["geodebulwark", "mirefang", "hrimspire", "hollowblade", "krakenmaw"];
const dayOf = (ms = Date.now()) => new Date(ms + 7 * 3600e3).toISOString().slice(0, 10);
function chestFor(floor, bossId, rand = Math.random) {
  const hi = floor >= 20, out = [{ id: "glintstone", n: hi ? 2 : 1 }, { id: "emberore", n: hi ? 2 : 1 }];
  if (floor % 10 === 0 || rand() < 0.35) out.push({ id: "gearbox", n: 1 });
  if (rand() < (hi ? 0.25 : 0.15)) out.push({ id: "sigilbox", n: 1 });
  if (rand() < 0.08 && bossId && MOBS[bossId]?.sigChance) out.push({ id: bossId + "_sig", n: 1 });
  if (floor >= 15 && rand() < 0.03) out.push({ id: pickOf(RELICS, rand), n: 1, b: 1 });
  return out;
}
async function openChest(acct, floor, bossId, now = Date.now()) {
  if (!isBoss(floor) || floor > CHEST_MAX) return null;
  const day = dayOf(now), t = now.toString(36), items = chestFor(floor, bossId).map((x, i) => ({ r: `c${t}.${floor}.${i}`, ...x }));
  await EmberSpire.updateOne({ acct, cday: { $ne: day } }, { $set: { cday: day, cfl: [] } });
  const u = await EmberSpire.updateOne({ acct, cday: day, cfl: { $ne: floor } }, { $push: { cfl: floor, pend: { $each: items } } });
  return u.modifiedCount ? items : null;
}
const byRank = (a, b) => b.best - a.best || b.lv - a.lv || a.at - b.at;
let topCache = { at: 0, week: "", top: [], champs: [] };
async function ranks(now = Date.now()) {
  const w = weekOf(now);
  if (topCache.week === w && now - topCache.at < 20_000) return topCache;
  const lw = lastWeek(w);
  const cur = await EmberSpire.find({ week: w, best: { $gt: 0 } }, { acct: 1, best: 1, bestLv: 1, bestName: 1, bestCls: 1, bestAt: 1 }).sort({ best: -1, bestLv: -1, bestAt: 1 }).limit(500).lean();
  // last week's three best: from accounts that have not played since, and from the ones that have
  const [a, b] = await Promise.all([
    EmberSpire.find({ week: lw, best: { $gt: 0 } }, { acct: 1, best: 1, bestLv: 1, bestName: 1, bestAt: 1 }).sort({ best: -1, bestLv: -1, bestAt: 1 }).limit(3).lean(),
    EmberSpire.find({ week: w, "prev.week": lw }, { acct: 1, prev: 1 }).sort({ "prev.best": -1, "prev.lv": -1, "prev.at": 1 }).limit(3).lean()]);
  const champs = [...a.map((d) => ({ acct: d.acct, name: d.bestName, best: d.best, lv: d.bestLv, at: d.bestAt })), ...b.map((d) => ({ acct: d.acct, ...d.prev }))].sort(byRank).slice(0, 3);
  topCache = { at: now, week: w, top: cur.map((d) => ({ acct: d.acct, name: d.bestName, cls: d.bestCls, best: d.best, lv: d.bestLv, at: d.bestAt })), champs };
  return topCache;
}

/* ---- runs: one per account ---- */
const runs = new Map(); // account -> run
const clean = (t, n) => String(t ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, n);
const sockOf = (ns, r) => (r.sid ? ns.sockets.get(r.sid) : null);
const tell = (ns, r, ev, data) => { const s = sockOf(ns, r); if (s) s.emit(ev, data); };

// the level comes from the saved hero of that name, so a game cannot claim a low one to get an easier climb
async function heroOf(socket) {
  const p = socket.data.presence || {}, name = clean(p.n, 16);
  const proj = {}; for (let n = 0; n < 6; n++) { const f = n ? "character" + n : "character"; for (const k of ["name", "lv", "cls"]) proj[`${f}.p.${k}`] = 1; }
  const a = await EmberAccount.findOne({ username: socket.data.username }, proj).lean();
  let saved = null;
  for (let n = 0; a && n < 6; n++) { const c = a[n ? "character" + n : "character"]?.p; if (c && clean(c.name, 16) === name && (!saved || c.lv > saved.lv)) saved = c; }
  if (!saved) return null;
  return { name, cls: clean(p.c || saved.cls, 20), lv: Math.min(99, Math.max(Math.floor(Number(saved.lv)) || 1, Math.floor(Number(p.lv)) || 1)) };
}
function offer(r, rand = Math.random) {
  const pool = Object.keys(BLESS).filter((k) => (r.bless[k] || 0) < BLESS[k]), out = [];
  while (out.length < 3 && pool.length) out.push(...pool.splice(Math.floor(rand() * pool.length), 1));
  return out;
}
const floorMsg = (r, now) => ({ floor: r.floor, boss: r.plan.boss, kind: r.plan.kind, lv: r.plan.lv, ms: Math.max(0, r.endAt - now), of: r.ms, intro: Math.max(0, r.goAt - now), mobs: r.plan.mobs, bless: r.bless, from: r.from,
  rule: r.rule, ...(r.curse ? { curse: r.curse } : {}), ...(r.sim.ring ? { ring: r.sim.ring, rr: HOLD_R, need: HOLD_MS, hold: Math.round(r.hold) } : {}) });
// may a curse be taken on the way to this floor?
const curseFor = (r, rand = Math.random) => (r.v >= 2 && !r.curse && !isBoss(r.floor + 1) && rand() < 0.5 ? pickOf(CURSES, rand) : "");
function beginFloor(ns, r, now = Date.now()) {
  const k = kindOf(r.floor, Math.random, r.v); r.plan = floorPlan(r.hero.lv, r.floor, Math.random, k && k === r.plan?.kind ? "" : k, r); // never the same special floor twice running
  r.sim = new SpireSim(r.plan); r.state = "fight"; r.evSent = 0; r.hold = 0; r.told = 0; r.up = r.sim.left();
  r.goAt = now + INTRO_MS; r.ms = r.plan.ms + (r.plan.kind === "last" ? 0 : 15_000 * (r.bless.time || 0)); r.endAt = r.goAt + r.ms; r.picks = null;
  tell(ns, r, "spireFloor", floorMsg(r, now));
}
function endRun(ns, r, why) {
  if (runs.get(r.acct) !== r) return;
  runs.delete(r.acct);
  tell(ns, r, "spireEnd", { why, floor: r.floor, cleared: r.cleared, coins: r.coins });
}
async function cleared(ns, r) {
  r.state = "paying"; r.cleared++;
  let pay = { coins: 0, got: 0 };
  try { pay = await payFloor(r.acct, r.floor, r.hero, Date.now(), r.curse ? 2 : 1); } catch { pay.err = 1; }
  let chest = null; try { chest = await openChest(r.acct, r.floor, r.plan.boss && r.plan.mobs[0].t); } catch { /* the floor still counts */ }
  if (runs.get(r.acct) !== r) return;
  r.coins += pay.coins; topCache.at = 0;
  if (r.floor >= MAX_FLOOR) return endRun(ns, r, "top");
  const freed = r.curse && r.plan.boss ? r.curse : ""; if (freed) r.curse = "";
  r.state = "pick"; r.picks = offer(r); r.offer = curseFor(r); const ms = PICK_MS + (chest ? 10_000 : 0); r.pickAt = Date.now() + ms;
  tell(ns, r, "spireClear", { floor: r.floor, coins: pay.coins, week: pay.got, max: WEEK_COINS, ...(pay.err ? { err: 1 } : {}), picks: r.picks, bless: r.bless, ms, ...(chest ? { chest } : {}), ...(r.offer ? { curse: r.offer } : {}), ...(freed ? { freed } : {}) });
  if (!r.picks.length) { r.floor++; beginFloor(ns, r); }
}
function take(ns, r, k, c) {
  if (r.state !== "pick" || !r.picks.includes(k)) return;
  if (c && r.offer) r.curse = r.offer; r.offer = "";
  r.bless[k] = (r.bless[k] || 0) + 1; r.floor++; beginFloor(ns, r);
}
function tickRun(ns, r, now = Date.now()) {
  const s = sockOf(ns, r);
  if (!s) { r.sid = null; if (!r.goneAt) r.goneAt = now; if (now - r.goneAt > BACK_MS) { endRun(ns, r, "gone"); return; } }
  if (r.state === "pick") { if (now >= r.pickAt) take(ns, r, r.picks[0]); return; }
  if (r.state !== "fight") return;
  const p = s && s.data.presence;
  if (now >= r.endAt) { if (r.plan.kind === "loot" || (r.plan.kind === "last" && p && !p.d)) cleared(ns, r); else endRun(ns, r, "time"); return; }
  const here = p && p.z === "spire" ? [{ id: clean(p.id || s.id, 16), x: Number(p.x) || 0, y: Number(p.y) || 0, dead: !!p.d, away: false }] : [];
  r.sim.tick(TICK_MS / 1000, here);
  sendRun(s, r);
  if (r.sim.ring && now >= r.goAt && here.length && !here[0].dead && inRing(r.sim.ring, here[0])) r.hold = Math.min(HOLD_MS, r.hold + TICK_MS);
  if (r.sim.ring && r.hold !== r.told && (r.hold >= HOLD_MS || r.hold - r.told >= 500)) { r.told = r.hold; tell(ns, r, "spireTask", { hold: r.hold }); }
  done(ns, r, now);
}
const inRing = (c, p) => Math.hypot(p.x - c[0], p.y - c[1]) <= HOLD_R;
// has the floor's task been done? (and the "hurry" week: every kill gives two seconds back)
function done(ns, r, now = Date.now()) {
  if (r.state !== "fight") return;
  const left = r.sim.left();
  if (r.rule === "hurry" && left < r.up && r.plan.kind !== "last" && r.plan.kind !== "loot") { r.endAt += 2000 * (r.up - left); tell(ns, r, "spireTask", { ms: Math.max(0, r.endAt - now) }); }
  r.up = left;
  if (!left || (r.sim.ring && r.hold >= HOLD_MS) || (r.plan.kind === "mark" && r.sim.mobs[0].dead)) cleared(ns, r);
}
function sendRun(s, r) {
  if (!s) return;
  const evs = r.sim.evs.filter((e) => e.i > r.evSent); if (evs.length) r.evSent = evs[evs.length - 1].i;
  s.emit("mobs", { z: "spire", mb: r.sim.snapshot(), ev: evs, en: 1 });
}
// hits from the player's update (socket.js), only ever on their own room's monsters
function spireHits(ns, socket, presence, msg) {
  const r = runs.get(socket.data.username);
  if (!r || r.sid !== socket.id || r.state !== "fight" || presence.z !== "spire" || !Array.isArray(msg.hx)) return;
  const who = { id: clean(presence.id || socket.id, 16), x: Number(presence.x) || 0, y: Number(presence.y) || 0, lv: r.hero.lv, rb: presence.rb === 1, j3: presence.j3 === 1, party: null };
  for (const h of msg.hx.slice(-24)) {
    if (!h || typeof h !== "object" || !(Number(h.i) > (r.hxSeen || 0))) continue;
    r.hxSeen = Number(h.i); r.sim.hit(who, h);
  }
  sendRun(socket, r);
  done(ns, r);
}

function attachSpire(socket, ns) {
  const acct = () => socket.data.username || null, err = (k) => socket.emit("spireErr", { k });
  let last = 0; const slow = (ms) => { const n = Date.now(); if (n - last < ms) return true; last = n; return false; };
  const on = (ev, fn) => socket.on(ev, async (m) => { try { await fn(m && typeof m === "object" ? m : {}); } catch { err("fail"); } });

  async function info() {
    if (!acct()) return err("login");
    const [d, t] = await Promise.all([book(acct()), ranks()]), name = clean(socket.data.presence?.n, 16), best = d.heroes?.[heroKey(name)] || 0;
    const at = t.top.findIndex((x) => x.acct === acct()), ch = t.champs.findIndex((x) => x.acct === acct() && x.name === name);
    socket.emit("spireInfo", { best, starts: startFloors(best), coins: d.coins, got: d.got, max: WEEK_COINS, week: d.best, rank: at + 1, minLv: MIN_LV, ends: weekEnds(d.week) - Date.now(), title: ch + 1,
      paid: d.fl, top: t.top.slice(0, 20).map((x) => ({ n: x.name, c: x.cls, l: x.lv, f: x.best, ...(x.acct === acct() ? { me: 1 } : {}) })), shop: SHOP, pend: d.pend, chest: d.cday === dayOf() ? d.cfl : [], chestMax: CHEST_MAX, run: runs.has(acct()) ? 1 : 0, rule: ruleOf(d.week) });
  }
  on("spireInfo", async () => { if (!slow(250)) await info(); });
  on("spireStart", async (m) => {
    if (!acct()) return err("login");
    if (socket.data.spBusy) return; socket.data.spBusy = true;
    try {
      const hero = await heroOf(socket);
      if (!hero) return err("save");
      if (hero.lv < MIN_LV) return err("level");
      const d = await book(acct()), starts = startFloors(d.heroes?.[heroKey(hero.name)]), from = starts.includes(m.from) ? m.from : 1;
      const old = runs.get(acct()); if (old) endRun(ns, old, "again");
      const r = { acct: acct(), sid: socket.id, hero, from, floor: from, bless: {}, cleared: 0, coins: 0, hxSeen: 0, v: m.v === 2 ? 2 : 1, rule: ruleOf(d.week), curse: "", offer: "" };
      // starting higher up would mean arriving without the blessings picked on the way: three for every five floors skipped
      for (let k = Math.floor((from - 1) / BOSS_EVERY) * 3; k > 0; k--) { const o = offer(r); if (o.length) r.bless[o[0]] = (r.bless[o[0]] || 0) + 1; }
      if (r.rule === "gift") { const o = offer(r); if (o.length) r.bless[o[0]] = (r.bless[o[0]] || 0) + 1; }
      runs.set(r.acct, r); beginFloor(ns, r);
    } finally { socket.data.spBusy = false; }
  });
  // the connection dropped for a moment (a phone, a lift): the same run goes on, its clock never stopped
  on("spireBack", () => { const r = runs.get(acct()); if (!r) return socket.emit("spireEnd", { why: "gone", floor: 0, cleared: 0, coins: 0 });
    r.sid = socket.id; r.goneAt = 0; r.hxSeen = 0;
    if (r.state === "fight") { socket.emit("spireFloor", { ...floorMsg(r, Date.now()), back: 1 }); }
    else if (r.state === "pick") socket.emit("spireClear", { floor: r.floor, coins: 0, picks: r.picks, bless: r.bless, ms: Math.max(1000, r.pickAt - Date.now()), back: 1, ...(r.offer ? { curse: r.offer } : {}) }); });
  const mine = () => { const r = runs.get(acct()); return r && r.sid === socket.id ? r : null; };
  on("spirePick", (m) => { const r = mine(); if (r) take(ns, r, String(m.k), m.c === 1); });
  on("spireLeave", () => { const r = mine(); if (r) endRun(ns, r, "left"); });
  on("spireDown", () => { const r = mine(); if (r && r.state === "fight") endRun(ns, r, "down"); });
  on("spireBuy", async (m) => {
    if (!acct()) return err("login");
    const it = Object.hasOwn(SHOP, String(m.id)) ? SHOP[m.id] : null, r = clean(m.r, 24);
    if (!it || !r) return err("item");
    await book(acct());
    // one atomic step: enough coins, not this same purchase again, and nothing piling up unconfirmed
    const u = await EmberSpire.updateOne({ acct: acct(), coins: { $gte: it.c }, "pend.r": { $ne: r }, "pend.19": { $exists: false } }, { $inc: { coins: -it.c }, $push: { pend: { r, id: String(m.id) } } });
    if (!u.modifiedCount) return err("coins");
    const d = await EmberSpire.findOne({ acct: acct() }, { coins: 1 }).lean();
    socket.emit("spireBought", { r, id: String(m.id), b: it.b || 0, coins: d.coins });
  });
  on("spireGot", async (m) => { if (acct()) await EmberSpire.updateOne({ acct: acct() }, { $pull: { pend: { r: clean(m.r, 24) } } }); });
}
function startSpire(ns) {
  setInterval(() => { for (const r of [...runs.values()]) { try { tickRun(ns, r); } catch { endRun(ns, r, "gone"); } } }, TICK_MS).unref();
}

module.exports = { kindOf, ruleOf, CURSES, RULES, HOLD_MS, HOLD_R, LAST_MS, _beginFloor: beginFloor, _tickRun: tickRun, _take: take, _curseFor: curseFor, heroOf, attachSpire, startSpire, spireHits, floorPlan, SpireSim, chestFor, openChest, weekOf, lastWeek, startFloors, coinsFor, book, payFloor, ranks, SHOP, BLESS, _runs: runs, _clearRanks: () => { topCache = { at: 0, week: "", top: [], champs: [] }; } };
