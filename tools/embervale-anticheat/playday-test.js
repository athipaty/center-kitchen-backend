// Run: node tools/embervale-anticheat/playday-test.js (no database, nothing is sent)
const { build, toRow } = require(require("path").join(__dirname, "../../routes/embervale/playday.js"));
let ok = 0, bad = 0; const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); c ? ok++ : bad++; };
const now = Date.parse("2026-12-24T05:00:00Z"), D = (n) => new Date(now + 7 * 3600e3 - n * 86400e3).toISOString().slice(0, 10);
const id = (c) => c.repeat(16);
const send = (c, ago, x = {}) => toRow({ id: id(c), day: D(ago), first: D(ago), v: "2.3.699", lv: 3, cls: "novice", play: 600, f: {}, w: {}, fps: 40, fn: 300, ln: 300, lo: 30, q3: 60, dev: { m: 1, os: "Android", mem: 4 }, ...x }, now - ago * 86400e3);
// what comes in
t(send("a", 0).play === 600, "a normal summary is kept");
t(!toRow({ id: "x", day: D(0) }, now) && !toRow({ id: id("a"), day: "2026-99-99" }, now) && !toRow({ id: id("a"), day: D(9) }, now) && !toRow(null, now), "a bad id, a bad day and an old day are refused");
const e = send("a", 0, { name: "Somchai", username: "som", f: { trade: 2, evil: 9, $where: 1 }, w: { shop: 3, "a.b": 1, $x: 1 }, lv: 1e9, play: -5, dev: { os: "<b>", ip: "1.2.3.4" } });
t(!JSON.stringify(e).match(/Somchai|som"|evil|\$|a\.b|<|1\.2\.3\.4/) && e.f.trade === 2 && e.lv === 99 && e.play === 0 && e.fn === 0 && e.lo === 0, "names, unknown keys and wild numbers do not get in");
// who comes back
const rows = [send("a", 10), send("a", 9, { first: D(10) }), send("a", 2, { first: D(10), lv: 22, cls: "ranger", f: { trade: 1, party: 5 }, w: { shop: 1 } }), // new, back after 1 and 8 days
  send("b", 10, { lv: 6 }), // new, never back
  send("c", 1), send("c", 0, { first: D(1), f: { party: 9 } }), // back the next day; too young for day 7
  send("d", 9, { old: 1, lv: 45, cls: "shade" }), send("d", 1, { old: 1, first: D(9), lv: 46, cls: "shade", v: "2.3.700", fps: 58, lo: 0, q3: 0, dev: { os: "Windows" } }),
  send("e", 0, { fn: 10, ln: 10 })];
const r = build(rows, 7, now);
t(JSON.stringify(r.back) === JSON.stringify([{ n: 1, of: 3, c: 2 }, { n: 7, of: 2, c: 1 }, { n: 30, of: 0, c: 0 }]), "came back: " + JSON.stringify(r.back));
t(r.oldBack[1].of === 1 && r.oldBack[1].c === 1, "players from before are counted apart " + JSON.stringify(r.oldBack));
t(r.gone === 1 && r.stop.find((x) => x.k === "Lv 5-9").c === 1, "stopped: 7 days without a visit, by level");
t(r.n === 4 && r.total === 5 && r.daily.length === 7 && r.daily[6].n === 2 && r.daily[6].fresh === 1, "players a day " + JSON.stringify(r.daily.slice(-2)));
t(r.feats.find((x) => x.k === "party").c === 2 && r.feats.find((x) => x.k === "party").per === 9 && r.feats.find((x) => x.k === "duel").c === 0, "features: players, and an unused one shows as 0");
t(r.byVer[0].k === "2.3.700" && r.byVer[0].fps === 58 && r.byDev.some((x) => x.k === "Android 4 GB" && x.lo === 10 && x.q3 === 20), "speed by version and phone " + JSON.stringify(r.byDev));
t(build([], 7, now).n === 0, "no rows yet: no crash");
const many = []; for (let i = 0; i < 60000; i++) many.push({ ...rows[i % rows.length], pid: "p" + (i % 9000) });
const t0 = Date.now(); build(many, 30, now); t(Date.now() - t0 < 4000, "60000 rows: " + (Date.now() - t0) + " ms");
console.log(`\n${ok} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
