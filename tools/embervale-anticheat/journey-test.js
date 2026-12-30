// Run: node tools/embervale-anticheat/journey-test.js (no database, nothing is sent)
const root = require("path").join(__dirname, "../../") + "/";
const { pairRows } = require(root + "routes/embervale/journey.js");
const { ZoneSim } = require(root + "routes/embervale/sim.js");
let ok = 0, bad = 0; const t = (c, msg) => { console.log((c ? "✓ " : "✗ ") + msg); c ? ok++ : bad++; };
const T = Date.parse("2026-12-23T08:00:00Z");
const row = (jid, min, br, w, h, flags, x = {}) => ({ jid, first: new Date(T + min * 60e3), dev: { os: "Android", br, w, h, mem: 8, cores: 8, ...x.dev }, flags, old: x.old });
const run = (...r) => { const o = pairRows(r); return { n: o.rows.length, p: o.paired, ids: o.rows.map((x) => x.jid).join() }; };
const app = row("a", 0, "In-app", 360, 640, ["title"]);
let r = run(app, row("b", 1, "Chrome", 360, 700, ["start"])); t(r.n === 1 && r.p === 1 && r.ids === "b", "chat app then Chrome: one player, the browser row stays");
r = run(app, row("b", 1, "Chrome", 800, 360, ["start"])); t(r.n === 1, "turned sideways in between: still one");
r = run(app, row("b", 1, "Chrome", 393, 700, ["start"])); t(r.n === 2, "another screen size: two players");
r = run(app, row("b", 1, "Chrome", 360, 700, ["start"], { dev: { mem: 4 } })); t(r.n === 2, "another amount of memory: two players");
r = run(app, row("b", 30, "Chrome", 360, 700, ["start"])); t(r.n === 2, "half an hour later: two players");
r = run(row("a", 0, "In-app", 360, 640, ["title", "start"]), row("b", 1, "Chrome", 360, 700, ["start"])); t(r.n === 2, "played inside the chat app: counts on its own");
r = run(app, row("a2", 0.5, "In-app", 360, 640, ["title"]), row("b", 1, "Chrome", 360, 700, ["start"])); t(r.n === 2 && r.p === 1, "two chat-app rows, one browser: only one is paired");
r = run(app, row("b", 1, "Chrome", 360, 700, ["start"], { old: true })); t(r.n === 0 && r.p === 0, "the browser row was a returning player: both left out");
r = run({ jid: "x", first: new Date(T), flags: [] }); t(r.n === 1, "a row without device details is kept");
const many = []; for (let i = 0; i < 5000; i++) many.push(row("m" + i, i / 100, i % 2 ? "Chrome" : "In-app", 360, 640, i % 2 ? ["start"] : ["title"]));
const t0 = Date.now(); pairRows(many); t(Date.now() - t0 < 6000, "5000 rows on a busy launch hour: " + (Date.now() - t0) + " ms");
// the safe start in Greenmoss Meadow
const near = {}, all = {};
for (let k = 0; k < 60; k++) for (const m of new ZoneSim("meadow").mobs) { all[m.type] = (all[m.type] || 0) + 1; if (Math.hypot(m.x - 144, m.y - 400) < 620) near[m.type] = (near[m.type] || 0) + 1; }
t(Object.keys(near).filter((k) => k !== "sproutling").every((k) => k === "hopper" && near[k] < 30) && near.sproutling / 60 > 7, "round the start: " + JSON.stringify(near) + " in 60 worlds");
t(all.hopper === 14 * 60 && all.mossbug === 9 * 60, "as many monsters as before");
let zones = 0; for (const z of Object.keys(require(root + "routes/embervale/world.json").zones)) { new ZoneSim(z); zones++; } t(zones > 5, zones + " regions still fill up");
console.log(`\n${ok} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
