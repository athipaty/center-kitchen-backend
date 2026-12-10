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
  console.log(`\n${ok} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
})();
