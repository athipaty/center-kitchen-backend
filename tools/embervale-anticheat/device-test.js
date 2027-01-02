// Run: node tools/embervale-anticheat/device-test.js (no database): only admins can ask what online players play on
process.env.EMBERVALE_ADMINS = "boss";
const { attachMod, cleanDevice } = require(require("path").join(__dirname, "../../routes/embervale/mod.js"));
let ok = 0, bad = 0; const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); c ? ok++ : bad++; };
const ns = { sockets: new Map() };
const sock = (id, username, ua, dv) => { const h = {}, s = { id, data: { username, channel: "world-1", dv: cleanDevice(dv) }, handshake: { headers: { "user-agent": ua } }, on: (e, f) => { h[e] = f; }, emit() {}, h }; ns.sockets.set(id, s); attachMod(s, ns); return s; };
const A = sock("a", "boss", "Mozilla/5.0 (Windows NT 10.0)"), B = sock("b", null, "Mozilla/5.0 (Linux; Android 14)");
sock("c", "pip", "Mozilla/5.0 (Macintosh; Intel Mac OS X)", { os: "iOS", app: 1, ip: "1.2.3.4" }); sock("d", null, undefined, { os: "<b>" });
const off = sock("e", null, "x"); off.data.channel = null;
let r = null; A.h.modDevices({}, (x) => { r = x; });
t(r && r.peers.a.os === "Windows" && r.peers.b.os === "Android" && r.peers.b.app === 0, "an admin gets them, older games from the browser's name " + JSON.stringify(r));
t(JSON.stringify(r.peers.c) === '{"os":"iOS","app":1}' && r.peers.d.os === "Other" && !r.peers.e, "only the two known fields get in; nobody outside a channel");
let n = 0; B.h.modDevices({}, () => n++); ns.sockets.get("c").h.modDevices({}, () => n++); t(cleanDevice({ os: "Android", app: 2 }).app === 2 && cleanDevice({ os: "Android", app: 9 }).app === 0, "the Google Play app is told apart (app 2)"); t(n === 0, "guests and players get no answer");
A.h.modDevices(null); A.h.modDevices({}, "x"); t(true, "a bad message does not crash it");
console.log(`\n${ok} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
