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
  s.on("connect", () => s.emit("join", { room, ...(pb ? { pb: pb === true ? 1 : pb } : {}) }));
  s.on("peer", (m) => { me.singles++; me.got.push(m); });
  s.on("peers", (b) => { me.batches++; if (b.f) me.far = (me.far || 0) + 1; me.got.push(...b.p); });
  me.send = (x) => s.emit("presence", { n: name, z: me.zone, x, y: 100, id: name, hx: [], ts: Date.now() });
  return me;
}
(async () => {
  const A = player("A", "meadow", true), B = player("B", "meadow", true), C = player("C", "meadow", false), F = player("F", "town", true), G = player("G", "town", 3), H = player("H", "dunes", 3);
  await wait(Number(process.env.WAIT) || 600);
  for (const p of [A, B, C, F, G, H]) p.send(1); await wait(Number(process.env.WAIT) || 400);
  for (const p of [A, B, C, F, G, H]) p.got = [], p.batches = 0, p.singles = 0, p.far = 0;
  for (let i = 0; i < 10; i++) { A.send(10 + i); await wait(10); } // 10 updates in 100 ms
  await wait(Number(process.env.WAIT) || 200);
  // (game v2.3.810) news goes out at most every 30 ms now, so 10 updates in ~110 ms come in up to 5 batches (4 before)
  const fromA = (p) => p.got.filter((m) => m.peer === A.s.id);
  ok(B.batches >= 1 && B.batches <= 6 && fromA(B).length <= 6 && fromA(B).at(-1).presence.x === 19, `a batch game gets A's updates in a few batches, the latest last (${B.batches} batches, x=${fromA(B).at(-1)?.presence.x})`);
  ok(C.batches === 0 && C.singles >= 1 && fromA(C).at(-1).presence.x === 19, `an older game still gets single "peer" messages (${C.singles})`);
  ok(!A.got.some((m) => m.peer === A.s.id) || A.batches > 0, "A's own entry may come in the batch (the game skips it)");
  ok(fromA(F).length === 0, "a player in another area gets nothing straight away");
  await wait(1200); A.send(30); await wait(400);
  ok(fromA(F).length >= 1 && !("hx" in (fromA(F).at(-1).presence)), `...and a slim copy within about a second (${fromA(F).length})`);
  ok(fromA(B).every((m) => "hx" in m.presence), "the same area never gets the slim copy");
  ok(G.far >= 1 && G.far <= G.batches && fromA(G).length >= 1, `pb:3: one far batch for the channel carries the slim copies (${G.far} far batches)`);
  B.got = []; A.send(40); A.s.disconnect(); await wait(300);
  ok(fromA(B).length === 0, "an update waiting when a player leaves is dropped, so they do not come back");
  // pb:2 (v2.3.127): only what changed, both ways
  const room2 = room + "x";
  const mk = (name, pb) => { const s = io(url + "/embervale", { transports: ["websocket"], reconnection: false }); const me = { s, got: [], seen: {} };
    s.on("connect", () => s.emit("join", { room: room2, pb })); s.on("joined", (j) => { me.pd = j.pd; });
    s.on("peers", (b) => { for (const m of b.p) { if (m.peer === s.id) continue; me.got.push(m); if (m.pd) { const o = me.seen[m.peer]; if (o) { Object.assign(o, m.pd); for (const k of m._rm || []) delete o[k]; } } else me.seen[m.peer] = { ...m.presence }; } });
    s.on("peer", (m) => { me.got.push(m); me.seen[m.peer] = { ...m.presence }; }); return me; };
  const X = mk("X", 2), Y = mk("Y", 2), Z = mk("Z", 1);
  await wait(Number(process.env.WAIT) || 600);
  ok(X.pd === 1, "the server says it takes changes only");
  X.s.emit("presence", { n: "X", z: "meadow", x: 1, y: 1, lk: "abc", em: "hi", hx: [], ts: 1 });
  Y.s.emit("presence", { n: "Y", z: "meadow", x: 5, y: 5, hx: [], ts: 1 }); Z.s.emit("presence", { n: "Z", z: "meadow", x: 9, y: 9, hx: [], ts: 1 });
  await wait(Number(process.env.WAIT) || 300); Y.got = []; Z.got = [];
  X.s.emit("presence", { pd: 1, x: 2, ts: 2 }); X.s.emit("presence", { pd: 1, y: 3, _rm: ["em"], ts: 3 });
  await wait(Number(process.env.WAIT) || 300);
  const yx = Y.got.filter((m) => m.peer === X.s.id), zx = Z.got.filter((m) => m.peer === X.s.id);
  ok(yx.length >= 1 && yx.every((m) => m.pd && !m.presence) && !("lk" in Object.assign({}, ...yx.map((m) => m.pd))), "a pb:2 game gets only the changed fields " + JSON.stringify(yx));
  const sy = Y.seen[X.s.id] || {};
  ok(sy.x === 2 && sy.y === 3 && sy.lk === "abc" && !("em" in sy), "and putting them together gives the whole update " + JSON.stringify(sy));
  ok(zx.length >= 1 && zx.at(-1).presence && zx.at(-1).presence.x === 2 && zx.at(-1).presence.y === 3 && !("em" in zx.at(-1).presence), "a pb:1 game in the same area gets whole updates");
  const W = mk("W", 2); await wait(Number(process.env.WAIT) || 600); W.s.emit("presence", { pd: 1, x: 7, ts: 4 }); await wait(Number(process.env.WAIT) || 300);
  ok(!(Y.seen[W.s.id]), "a change from a player the server has no whole update of is ignored");
  for (const p of [B, C, F, G, H, X, Y, Z, W]) p.s.close();
  console.log(fails.length ? fails.length + " failed" : "all passed"); process.exit(fails.length ? 1 : 0);
})();
