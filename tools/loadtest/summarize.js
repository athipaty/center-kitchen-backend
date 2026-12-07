// Summarise a load test run (run.sh): one row per step, from the second half of each step (after the new bots settle).
const fs = require("fs"), path = require("path");
const OUT = process.argv[2] || path.join(__dirname, "out");
const read = (f) => fs.readFileSync(path.join(OUT, f), "utf8").split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
const steps = fs.readFileSync(path.join(OUT, "steps.log"), "utf8").trim().split("\n").map((l) => l.split(" "));
const srv = read("server.log"), bots = fs.readdirSync(OUT).filter((f) => f.startsWith("bots-")).flatMap((f) => read(f).map((r) => ({ ...r, f })));
const med = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const max = (a) => (a.length ? Math.max(...a) : 0);
const rows = [];
for (let i = 0; i < steps.length - 1; i++) {
  if (steps[i][1] !== "step") continue;
  const a = Number(steps[i][0]), b = Number(steps[i + 1][0]), from = a + (b - a) / 2;
  const S = srv.filter((r) => r.t >= from && r.t < b), B = bots.filter((r) => r.t >= from && r.t < b);
  const byT = {}; for (const r of B) { (byT[Math.round(r.t / 5000)] ||= {}); byT[Math.round(r.t / 5000)][r.f] = r; }
  const conns = Object.values(byT).map((o) => Object.values(o).reduce((n, r) => n + r.conn, 0));
  rows.push({ target: Number(steps[i][2]), players: med(S.map((r) => r.players)), connected: max(conns),
    cpu: med(S.map((r) => r.cpu)), lagP99: med(S.map((r) => r.lagP99)), lagMax: max(S.map((r) => r.lagMax)),
    outMsgS: med(S.map((r) => r.outMsgS)), outKBs: med(S.map((r) => r.outKBs)), rssMB: max(S.map((r) => r.rssMB)),
    nearP50: med(B.map((r) => r.dlyP50)), nearP95: med(B.map((r) => r.dlyP95)), nearP99: max(B.map((r) => r.dlyP99)),
    pingP95: med(B.map((r) => r.pingP95)), drops: max(B.map((r) => r.drops)), botLag: max(B.map((r) => r.selfLagP99)) });
}
console.table(rows);
fs.writeFileSync(path.join(OUT, "summary.json"), JSON.stringify(rows, null, 1));
