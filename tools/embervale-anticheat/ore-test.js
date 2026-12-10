// Run: node tools/embervale-anticheat/ore-test.js (no database needed)
// Brannoc's daily ore is counted per account: 3 of each a day, whichever hero buys
const root = require("path").join(__dirname, "../../") + "/";
const docs = [{ _id: "a1" }, { _id: "a2" }];
const ok1 = (v, c) => c && typeof c === "object"
  ? Object.entries(c).every(([op, x]) => op === "$ne" ? v !== x : op === "$gte" ? v >= x : op === "$not" ? !ok1(v, x) : false)
  : v === c;
const match = (d, q) => Object.entries(q).every(([k, c]) => ok1(d[k], c));
const Account = {
  findById: (id) => ({ lean: async () => docs.find((d) => d._id === id) || null }),
  updateOne: async (q, u) => { const d = docs.find((x) => match(x, q)); if (!d) return { matchedCount: 0, modifiedCount: 0 };
    Object.assign(d, u.$set || {}); for (const [k, n] of Object.entries(u.$inc || {})) d[k] = (d[k] || 0) + n; return { matchedCount: 1, modifiedCount: 1 }; },
};
const express = require(root + "node_modules/express");
const { oreRouter } = require(root + "routes/embervale/orebuy.js");
let clock = Date.UTC(2026, 11, 10, 10);
const auth = (req, res, next) => { const id = req.get("x-acct"); if (!id) return res.status(401).json({}); req.ember = { id }; next(); };
const app = express(); app.use(express.json()); app.use(oreRouter({ Account, auth, now: () => clock }));
const srv = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + srv.address().port;
  const call = async (m, p, body, acct) => { const r = await fetch(base + p, { method: m, headers: { "Content-Type": "application/json", ...(acct ? { "x-acct": acct } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, j: await r.json() }; };
  let ok = 0, bad = 0; const t = (c, msg) => { console.log((c ? "✓ " : "✗ ") + msg); c ? ok++ : bad++; };
  try {
    t((await call("GET", "/ore")).status === 401, "needs a login");
    const g = (await call("GET", "/ore", null, "a1")).j;
    t(g.emberore === 0 && g.glintstone === 0 && g.max === 3 && g.day === "2026-12-10", "a fresh account has 3 of each to buy today");
    const buys = []; for (let i = 0; i < 5; i++) buys.push((await call("POST", "/ore/buy", { id: "emberore" }, "a1")).status);
    t(buys.join() === "200,200,200,409,409", "3 Ember Ore, then no more for that account (" + buys.join() + ")");
    const full = (await call("POST", "/ore/buy", { id: "emberore" }, "a1")).j;
    t(full.full === true && full.emberore === 3, "the refusal says the stock is gone");
    t((await call("POST", "/ore/buy", { id: "glintstone" }, "a1")).j.glintstone === 1, "Glintstone has its own 3");
    t((await call("POST", "/ore/buy", { id: "emberore" }, "a2")).status === 200, "another account has its own count");
    t((await call("POST", "/ore/buy", { id: "gold" }, "a1")).status === 400, "only the two ores");
    const par = await Promise.all([1, 2, 3, 4, 5].map(() => call("POST", "/ore/buy", { id: "glintstone" }, "a2")));
    t(par.filter((r) => r.status === 200).length === 3, "five taps at once still buy only 3");
    clock += 24 * 3600e3;
    const nd = (await call("GET", "/ore", null, "a1")).j;
    t(nd.emberore === 0 && nd.day === "2026-12-11", "the next Thai day the stock is back");
    t((await call("POST", "/ore/buy", { id: "emberore" }, "a1")).j.emberore === 1, "and can be bought again");
    clock = Date.UTC(2026, 11, 11, 16, 59); const before = (await call("GET", "/ore", null, "a1")).j.day;
    clock = Date.UTC(2026, 11, 11, 17, 1); const after = (await call("GET", "/ore", null, "a1")).j.day;
    t(before === "2026-12-11" && after === "2026-12-12", "the day turns at midnight Thai time");
  } catch (e) { console.log("✗ crashed: " + e.stack); bad++; }
  console.log(`\n${ok} passed, ${bad} failed`); srv.close(); process.exit(bad ? 1 : 0);
});
