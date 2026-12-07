// Checks the batched player updates (game v2.3.126) against a running load-test server:
//   node tools/loadtest/server.js 4200 &  node tools/loadtest/batchcheck.js http://127.0.0.1:4200
const { io } = require("socket.io-client");
const url = process.argv[2] || "http://127.0.0.1:4200";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const room = "bc" + Date.now().toString(36);
const fails = [];
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fails.push(m); };
function player(name, zone, pb) {
  const s = io(url + "/embervale", { transports: ["websocket"], reconnection: false });
  const me = { s, got: [], batches: 0, singles: 0, zone };
  s.on("connect", () => s.emit("join", { room, ...(pb ? { pb: 1 } : {}) }));
  s.on("peer", (m) => { me.singles++; me.got.push(m); });
  s.on("peers", (b) => { me.batches++; me.got.push(...b.p); });
  me.send = (x) => s.emit("presence", { n: name, z: me.zone, x, y: 100, id: name, hx: [], ts: Date.now() });
  return me;
}
(async () => {
  const A = player("A", "meadow", true), B = player("B", "meadow", true), C = player("C", "meadow", false), F = player("F", "town", true);
  await wait(Number(process.env.WAIT) || 600);
  for (const p of [A, B, C, F]) p.send(1); await wait(Number(process.env.WAIT) || 400);
  for (const p of [A, B, C, F]) p.got = [], p.batches = 0, p.singles = 0;
  for (let i = 0; i < 10; i++) { A.send(10 + i); await wait(10); } // 10 updates in 100 ms
  await wait(Number(process.env.WAIT) || 200);
  const fromA = (p) => p.got.filter((m) => m.peer === A.s.id);
  ok(B.batches >= 1 && B.batches <= 4 && fromA(B).length <= 4 && fromA(B).at(-1).presence.x === 19, `a batch game gets A's updates in a few batches, the latest last (${B.batches} batches, x=${fromA(B).at(-1)?.presence.x})`);
  ok(C.batches === 0 && C.singles >= 1 && fromA(C).at(-1).presence.x === 19, `an older game still gets single "peer" messages (${C.singles})`);
  ok(!A.got.some((m) => m.peer === A.s.id) || A.batches > 0, "A's own entry may come in the batch (the game skips it)");
  ok(fromA(F).length === 0, "a player in another area gets nothing straight away");
  await wait(1200); A.send(30); await wait(400);
  ok(fromA(F).length >= 1 && !("hx" in (fromA(F).at(-1).presence)), `...and a slim copy within about a second (${fromA(F).length})`);
  ok(fromA(B).every((m) => "hx" in m.presence), "the same area never gets the slim copy");
  B.got = []; A.send(40); A.s.disconnect(); await wait(300);
  ok(fromA(B).length === 0, "an update waiting when a player leaves is dropped, so they do not come back");
  for (const p of [B, C, F]) p.s.close();
  console.log(fails.length ? fails.length + " failed" : "all passed"); process.exit(fails.length ? 1 : 0);
})();
