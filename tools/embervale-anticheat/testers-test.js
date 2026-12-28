// The Android tester list: who may install now (game v2.3.760). Run: node tools/embervale-anticheat/testers-test.js (no database needed)
process.env.EMBERVALE_ADMINS = "boss"; process.env.JWT_SECRET = process.env.JWT_SECRET || "test"; process.env.EMBERVALE_JWT_SECRET = process.env.EMBERVALE_JWT_SECRET || "test";
const root = require("path").join(__dirname, "../../") + "/", auth = require(root + "utils/embervaleAuth"), Module = require("module");
// fake log-in: the token is the user name
auth.verifyEmbervaleToken = (t) => ({ username: t }); auth.requireEmbervaleAuth = (q, r, n) => { const h = q.headers.authorization; if (!h) return r.status(401).json({}); q.ember = { username: h.slice(7) }; n(); };
const ET = require(root + "models/embervale/EmberTester");
const A = "a".repeat(24), B = "b".repeat(24), rows = [{ _id: A, email: "a@gmail.com", user: "ann", at: 1, added: null }, { _id: B, email: "b@gmail.com", user: "ann", at: 2, added: null }];
const q = (f) => { const l = rows.filter((r) => Object.entries(f).every(([k, v]) => r[k] === v)).sort((x, y) => y.at - x.at); return { sort() { return this; }, lean: async () => l[0] || null }; };
ET.findOne = q; ET.find = () => ({ sort() { return this; }, lean: async () => rows });
ET.updateMany = async (f, u) => { for (const r of rows) if (f._id.$in.includes(r._id)) Object.assign(r, u.$set); };
let ok = 0, bad = 0; const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); c ? ok++ : bad++; };
(async () => {
  const app = require("express")(); app.use(require("express").json()); app.use(require(root + "routes/embervale/testers.js").testersRouter);
  const s = app.listen(0, "127.0.0.1"); await new Promise((r) => s.once("listening", r));
  const go = (m, p, b, who) => fetch(`http://127.0.0.1:${s.address().port}${p}`, { method: m, headers: { "Content-Type": "application/json", ...(who ? { Authorization: "Bearer " + who } : {}) }, body: b && JSON.stringify(b) }).then(async (r) => ({ st: r.status, ...(await r.json()) }));
  t((await go("POST", "/testers/ready", { email: "a@gmail.com" })).ready === false, "signed up, not in the Play Console yet: not ready");
  t((await go("POST", "/testers/added", { ids: [A] })).st === 401 && (await go("POST", "/testers/added", { ids: [A] }, "ann")).st === 403 && !rows[0].added, "only admins can mark emails");
  t((await go("POST", "/testers/added", { ids: [A, "nonsense"] }, "boss")).ok && !!rows[0].added && !rows[1].added, "an admin marks the ones on the screen only");
  t((await go("POST", "/testers/ready", { email: "A@gmail.com " })).ready === true, "now that email is ready");
  t((await go("POST", "/testers/ready", { email: "b@gmail.com" }, "ann")).ready === false, "a changed email waits for its own mark");
  t((await go("POST", "/testers/ready", {}, "ann")).ready === false && (await go("POST", "/testers/ready", {})).ready === false, "no email on the device: the account's last sign-up counts; a guest gets no");
  t((await go("GET", "/testers", null, "boss")).testers[0].added === true, "the admin list says who is marked");
  await go("POST", "/testers/added", { ids: [A], on: false }, "boss"); t((await go("POST", "/testers/ready", { email: "a@gmail.com" })).ready === false, "a mark can be undone");
  t((await go("POST", "/testers/ready", { email: { $ne: "" } })).ready === false, "odd input is harmless");
  s.close(); console.log(`\n${ok} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
})();
