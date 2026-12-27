// Run: node tools/embervale-anticheat/notify-test.js (nothing is really sent)
const root = require("path").join(__dirname, "../../") + "/";
process.env.EMBERVALE_NTFY_TOPIC = "test-topic";
const N = require(root + "routes/embervale/notify.js");
const sent = []; N._setSend(async (m) => sent.push(m));
let ok = 0, bad = 0; const t = (c, msg) => { console.log((c ? "✓ " : "✗ ") + msg); c ? ok++ : bad++; };
(async () => {
  const T = Date.parse("2026-12-10T12:00:00Z");
  await N.checkOnline(0, T); t(!sent.length, "nobody online: nothing sent");
  await N.checkOnline(1, T + 30e3); t(sent.length === 1 && /มีคนเข้าเกม/.test(sent[0].title) && sent[0].topic === "test-topic", "first player: one notification to the topic");
  await N.checkOnline(2, T + 60e3); t(sent.length === 1, "more players under 5: nothing more");
  await N.checkOnline(0, T + 90e3); await N.checkOnline(1, T + 120e3); t(sent.length === 1, "someone again within 10 minutes: no repeat");
  await N.checkOnline(0, T + 11 * 60e3); await N.checkOnline(1, T + 12 * 60e3); t(sent.length === 2, "after 10 minutes: tells again");
  await N.checkOnline(12, T + 13 * 60e3); t(sent.length === 3 && /10 คน/.test(sent[2].title), "jumping to 12 tells the 10 milestone once");
  await N.checkOnline(13, T + 14 * 60e3); await N.checkOnline(9, T + 15 * 60e3); await N.checkOnline(11, T + 16 * 60e3); t(sent.length === 3, "the same milestone is not repeated that day");
  await N.checkOnline(11, T + 24 * 3600e3); t(sent.length === 4 && /10 คน/.test(sent[3].title), "a new Thai day can tell milestones again");
  // Android testers: one message for a rush, the number only
  sent.length = 0; N.newTester(4, 20); N.newTester(5, 20); await new Promise(r => { setTimeout(r, 60); });
  t(sent.length === 1 && /2 คน/.test(sent[0].title) && /มี 5 คน/.test(sent[0].message) && /ขาดอีก 7/.test(sent[0].message), "two testers in a minute: one notification with the total and how many are missing");
  N.newTester(12, 20); await new Promise(r => { setTimeout(r, 60); }); t(sent.length === 2 && /ครบ 12/.test(sent[1].message), "at 12 it says the list is full enough");
  // the real route, with the database faked: a new email tells, the same email again does not, and no email or name leaves
  const ET = require(root + "models/embervale/EmberTester"), db = new Map(), real = setTimeout;
  ET.findOne = ({ email }) => ({ lean: async () => db.get(email) || null }); ET.estimatedDocumentCount = async () => db.size; ET.countDocuments = async () => db.size;
  ET.updateOne = async ({ email }) => { db.set(email, { email }); };
  const app = require("express")(); app.use(require("express").json()); app.use(require(root + "routes/embervale/testers.js").testersRouter);
  const srv = app.listen(0, "127.0.0.1"); await new Promise(r => srv.once("listening", r));
  global.setTimeout = (f, ms, ...a) => real(f, ms === 60000 ? 20 : ms, ...a); sent.length = 0;
  const post = () => fetch(`http://127.0.0.1:${srv.address().port}/testers`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "someone@gmail.com", name: "SecretHero" }) }).then(r => r.json());
  const a = await post(); await new Promise(r => real(r, 100)); const b = await post(); await new Promise(r => real(r, 100)); srv.close();
  t(a.ok && !a.again && b.again && sent.length === 1, "signing up tells once; signing up again with the same email does not");
  t(!/someone|gmail|SecretHero/.test(JSON.stringify(sent)), "no email and no name in the notification");
  console.log(`\n${ok} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
})();
