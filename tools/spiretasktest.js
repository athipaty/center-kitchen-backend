// the Spire's tasks, curses and weekly rules (game v2.3.830), with the books replaced: no database, no network
// node tools/spiretasktest.js
const R = __dirname + "/../", M = require(R + "models/embervale/EmberSpire");
const Sp = require(R + "routes/embervale/spire"); let ok = 0, bad = 0; const T = (c, n) => { c ? ok++ : (bad++, console.log("FAIL", n)); };
let doc = { acct: "a", week: Sp.weekOf(), got: 0, fl: [], best: 0, coins: 0, heroes: {} }, paid = [];
M.findOne = () => ({ lean: async () => ({ ...doc }) });
M.updateOne = async (q, u) => { if (u.$inc && u.$inc.got !== undefined) { paid.push(u.$inc.got); doc.got += u.$inc.got; } return { modifiedCount: 1 }; };
const wait = (ms) => new Promise((f) => setTimeout(f, ms));
function start(floor, kind, x = {}) {
  const sent = [], sock = { id: "s", data: { presence: { z: "spire", id: "me", x: 448, y: 448 } }, emit: (e, d) => sent.push([e, d]) }, ns = { sockets: new Map([["s", sock]]) };
  const r = { acct: "a", sid: "s", hero: { name: "H", lv: 80, cls: "x" }, from: 1, floor, bless: {}, cleared: 0, coins: 0, hxSeen: 0, v: 2, rule: "", curse: "", offer: "", ...x };
  Sp._runs.set("a", r); const rnd = Math.random, at = { horde: 0.1, champ: 0.2, loot: 0.3, last: 0.4, hold: 0.5, mark: 0.6, "": 0.9 }[kind]; let n = 0; Math.random = () => (n++ ? rnd() : at); Sp._beginFloor(ns, r); Math.random = rnd;
  return { r, ns, sock, sent, last: (e) => sent.filter((q) => q[0] === e).map((q) => q[1]).at(-1), n: (e) => sent.filter((q) => q[0] === e).length, p: sock.data.presence };
}
// the tick at a made-up time
const run = (g, from, ms, each) => { for (let t = from; t < from + ms && g.r.state === "fight"; t += 100) { if (each) each(t); Sp._tickRun(g.ns, g.r, t); } };
(async () => {
  // who gets which floors
  const count = (v) => { const c = {}; for (let i = 0; i < 40000; i++) { const k = Sp.kindOf(7, Math.random, v); c[k] = (c[k] || 0) + 1; } return c; }, c1 = count(1), c2 = count(2);
  T(!c1.last && !c1.hold && !c1.mark && Math.abs(c1.loot / 40000 - 0.1) < 0.01, "an old game gets the old floors only"); T(["horde", "champ", "loot", "last", "hold", "mark", ""].every((k) => c2[k] > 3500) && Math.abs(c2.loot / 40000 - 0.1) < 0.01, "a new one gets them all, treasure as often as before " + JSON.stringify(c2));
  T(!Sp.kindOf(1, () => 0.4, 2) && !Sp.kindOf(10, () => 0.4, 2), "never on floor 1 or with a boss");
  // every plan can be built and stood on, under every rule and curse
  for (const rule of ["", ...Sp.RULES]) for (const curse of ["", ...Sp.CURSES]) for (const kind of ["", "horde", "champ", "loot", "last", "hold", "mark"]) for (const f of [2, 9, 15, 33]) {
    const p = Sp.floorPlan(80, f, Math.random, f % 5 ? kind : "", { rule, curse }), s = new Sp.SpireSim(p);
    if (!(p.mobs.length >= 4 && p.mobs.length <= 20 && p.ms >= 25000 && p.mobs.every((m) => m.h > 0 && m.a > 0) && s.mobs.every((m) => s.canStand(m.x, m.y, 11)) && p.mobs.filter((m) => m.mk).length === (p.kind === "mark" ? 1 : 0) && p.mobs.filter((m) => m.c).length === (p.kind === "champ" ? 1 : 0) && !!s.ring === (p.kind === "hold"))) T(0, "plan " + [rule, curse, kind, f]); }
  T(1, "plans"); const flat = () => 0.5, P = (o, k = "") => Sp.floorPlan(80, 22, flat.bind(null), k, o);
  { let n = 0; const rr = () => ((n = (n * 16807 + 11) % 2147483647), n / 2147483647), at = (o) => { n = 5; return Sp.floorPlan(80, 22, rr, "", o); }, a = at({}), sum = (p, k) => p.mobs.reduce((q, m) => q + m[k], 0);
    const near = (a, b) => Math.abs(a / b - 1) < 0.01;
    let p = at({ curse: "tough" }); T(near(p.mobs[0].h / a.mobs[0].h, 1.4) && p.mobs[0].a === a.mobs[0].a && near(p.mobs[0].x / a.mobs[0].x, 1.5), "tough"); p = at({ curse: "brute" }); T(near(p.mobs[0].a / a.mobs[0].a, 1.25) && p.mobs[0].h === a.mobs[0].h, "brute"); p = at({ curse: "rush" }); T(p.ms === 67500, "rush");
    p = at({ rule: "swarm" }); T(p.mobs.length === a.mobs.length + 4 && near(p.mobs[0].x / p.mobs[0].h, a.mobs[0].x / a.mobs[0].h), "swarm: more, and no better to hunt on"); p = at({ rule: "giants" }); T(p.mobs.length === a.mobs.length - 2 && near(p.mobs[0].h / a.mobs[0].h, 1.5), "giants"); p = at({ rule: "hurry" }); T(p.ms === 75000, "hurry"); }
  // last: the clock runs out and that is the win; fallen it is not
  let g = start(7, "last"), t0 = g.r.goAt; T(g.last("spireFloor").kind === "last" && g.last("spireFloor").of === 30000, "last: 30 s"); run(g, t0, 29000); T(g.r.state === "fight", "not before the time is up"); run(g, t0 + 29000, 2000); await wait(20); T(g.r.state === "pick" && g.r.cleared === 1, "last: alive at the end clears it");
  g = start(7, "last", { bless: { time: 3 } }); T(g.r.ms === 30000, "Slow Sands does not make it longer");
  g = start(7, "last"); g.p.d = 1; run(g, g.r.goAt, 32000); await wait(20); T(g.last("spireEnd")?.why === "time", "fallen at the end does not count");
  // hold
  g = start(8, "hold"); const f = g.last("spireFloor"); T(f.ring && f.rr === Sp.HOLD_R && f.need === 15000, "hold: the ring is told"); t0 = g.r.goAt; g.p.x = f.ring[0] + 300; run(g, t0, 5000); T(g.r.hold === 0, "outside nothing counts"); g.p.x = f.ring[0]; g.p.y = f.ring[1]; run(g, t0 + 5000, 8000); T(Math.abs(g.r.hold - 8000) < 200 && g.last("spireTask").hold >= 7500, "inside it does, and the game hears of it " + g.r.hold);
  g.p.x += 300; run(g, t0 + 13000, 3000); T(Math.abs(g.r.hold - 8000) < 200, "stepping out keeps it"); g.p.x -= 300; run(g, t0 + 16000, 9000); await wait(20); T(g.r.state === "pick", "15 s in the ring clears it");
  g = start(8, "hold"); g.p.x = g.r.sim.ring[0]; g.p.y = g.r.sim.ring[1]; run(g, g.r.goAt - 2000, 1900); T(g.r.hold === 0, "not during the intro");
  // mark
  g = start(9, "mark"); g.r.sim.mobs[1].dead = true; run(g, g.r.goAt, 300); T(g.r.state === "fight", "another one is not enough"); g.r.sim.mobs[0].dead = true; run(g, g.r.goAt + 300, 300); await wait(20); T(g.r.state === "pick" && g.r.cleared === 1 && g.n("spireClear") === 1, "the marked one falls: cleared, once");
  // hurry: a kill gives time back, and the game is told
  g = start(6, "", { rule: "hurry" }); const e0 = g.r.endAt; g.r.sim.mobs[0].dead = g.r.sim.mobs[1].dead = true; run(g, g.r.goAt, 200); T(g.r.endAt === e0 + 4000 && g.last("spireTask").ms > 70000, "two kills, four seconds"); 
  // curses: offered to new games only, never before a boss, twice the coins, gone after the boss
  const offers = (o, n = 400) => { let k = 0; for (let i = 0; i < n; i++) if (Sp._curseFor({ v: 2, curse: "", floor: 6, ...o })) k++; return k; };
  T(offers({ v: 1 }) === 0 && offers({ curse: "frail" }) === 0 && offers({ floor: 9 }) === 0 && Math.abs(offers({}, 4000) / 4000 - 0.5) < 0.05, "offered half the time, when it may be");
  paid = []; g = start(6, "mark", { curse: "brute" }); g.r.sim.mobs[0].dead = true; run(g, g.r.goAt, 200); await wait(20); T(paid[0] === 4 && !g.last("spireClear").curse, "cursed: 4 coins for 2, and no second curse " + paid);
  paid = []; g = start(10, "", { curse: "brute" }); T(g.last("spireFloor").curse === "brute", "the floor says so"); for (const m of g.r.sim.mobs) m.dead = true; run(g, g.r.goAt, 200); await wait(20); T(paid[0] === 20 && g.last("spireClear").freed === "brute" && !g.r.curse, "the boss falls: 20 coins and free " + paid);
  doc.got = 99; paid = []; g = start(10, "", { curse: "brute" }); for (const m of g.r.sim.mobs) m.dead = true; run(g, g.r.goAt, 200); await wait(20); T(paid[0] === 1, "never above the week's 100"); doc.got = 0;
  g = start(6, "mark"); g.r.sim.mobs[0].dead = true; run(g, g.r.goAt, 200); await wait(20); g.r.offer = "tough"; Sp._take(g.ns, g.r, g.r.picks[0], true); T(g.r.curse === "tough" && g.last("spireFloor").curse === "tough" && g.r.floor === 7, "taken");
  g = start(6, "mark"); g.r.sim.mobs[0].dead = true; run(g, g.r.goAt, 200); await wait(20); g.r.offer = "tough"; Sp._take(g.ns, g.r, g.r.picks[0], false); T(!g.r.curse && !g.r.offer, "not taken, not had");
  g = start(6, "mark"); g.r.sim.mobs[0].dead = true; run(g, g.r.goAt, 200); await wait(20); g.r.offer = ""; Sp._take(g.ns, g.r, g.r.picks[0], true); T(!g.r.curse, "nothing to take when none was offered");
  // the weeks go through all six rules
  const seen = new Set(); for (let i = 0; i < 6; i++) seen.add(Sp.ruleOf(Sp.weekOf(Date.now() + i * 7 * 864e5))); T(seen.size === 6, "six weeks, six rules"); T(Sp.ruleOf("2026-12-28") === Sp.ruleOf("2027-02-08"), "and round again"); console.log("this week:", Sp.ruleOf(Sp.weekOf()));
  console.log(ok, "ok", bad, "bad"); process.exit(bad ? 1 : 0);
})().catch((e) => { console.log(e); process.exit(1); });
