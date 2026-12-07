// Sigilheart server health for launch day (game v2.3.130).
// 1. Every 10 s: players online, CPU (share of one core), event loop delay (how late the server answers), memory,
//    messages and data sent. Kept for 24 hours as one point a minute, for the admin window's "Server" tab (socket
//    "modStatus", admins only). A line goes to the Render log when the server is under strain.
// 2. Full house: when EMBER_MAX_PLAYERS are online (default 1200, from the load test: tools/loadtest) or the server has
//    been answering late (event loop delay p99 over 400 ms for the last 20 s), a new player is told "busy:" and their
//    game keeps playing on its own and tries again in a minute. Players already in are never pushed out; admins
//    always get in.
const { monitorEventLoopDelay } = require("perf_hooks");
const { isAdmin, isAdminName } = require("./mod");

const MAX_PLAYERS = Number(process.env.EMBER_MAX_PLAYERS) > 0 ? Number(process.env.EMBER_MAX_PLAYERS) : 1200;
const LAG_BUSY_MS = Number(process.env.EMBER_LAG_BUSY_MS) > 0 ? Number(process.env.EMBER_LAG_BUSY_MS) : 400;
const SAMPLE_MS = 10_000;
const KEEP_MIN = 24 * 60;

const M = { ns: null, now: null, mins: [], minAcc: null, out: 0, outBytes: 0, refused: 0, refusedToday: 0, peak: 0, peakAt: 0, strained: 0, started: Date.now(), day: "" };
const h = monitorEventLoopDelay({ resolution: 20 }); h.enable();
let cpu0 = process.cpuUsage(), t0 = Date.now();

function sample() {
  const c = process.cpuUsage(cpu0), dt = (Date.now() - t0) / 1000; cpu0 = process.cpuUsage(); t0 = Date.now();
  const players = M.ns ? M.ns.sockets.size : 0;
  const s = { t: Date.now(), players, cpu: Math.round((c.user + c.system) / 1e4 / dt), lagP99: Math.round(h.percentile(99) / 1e6),
    rssMB: Math.round(process.memoryUsage().rss / 1048576), outMsgS: Math.round(M.out / dt), outKBs: Math.round(M.outBytes / 1024 / dt) };
  h.reset(); M.out = 0; M.outBytes = 0;
  M.strained = s.lagP99 > LAG_BUSY_MS ? M.strained + 1 : 0;
  const day = new Date(s.t + 7 * 3600e3).toISOString().slice(0, 10); // Thailand date
  if (day !== M.day) { M.day = day; M.peak = 0; M.refusedToday = 0; }
  if (players > M.peak) { M.peak = players; M.peakAt = s.t; }
  M.now = s;
  // one point a minute: the most players, the average CPU and the worst delay of that minute
  const min = Math.floor(s.t / 60_000);
  if (!M.minAcc || M.minAcc.m !== min) {
    if (M.minAcc) { M.mins.push({ t: M.minAcc.m * 60_000, p: M.minAcc.p, c: Math.round(M.minAcc.c / M.minAcc.n), l: M.minAcc.l }); if (M.mins.length > KEEP_MIN) M.mins.shift(); }
    M.minAcc = { m: min, p: 0, c: 0, n: 0, l: 0 };
  }
  M.minAcc.p = Math.max(M.minAcc.p, players); M.minAcc.c += s.cpu; M.minAcc.n++; M.minAcc.l = Math.max(M.minAcc.l, s.lagP99);
  if (s.cpu > 85 || s.lagP99 > 250) console.warn(`[sigilheart] server under strain: ${players} players, CPU ${s.cpu}%, delay ${s.lagP99} ms`);
}
setInterval(() => { try { sample(); } catch { /* never let the monitor hurt the game */ } }, SAMPLE_MS).unref();

// is there room for one more? (asked before a new player connects)
function fullHouse(username) {
  if (isAdminName(username)) return null;
  const n = M.ns ? M.ns.sockets.size : 0;
  if (n >= MAX_PLAYERS || M.strained >= 2) { M.refused++; M.refusedToday++; return "busy: The server is full right now."; }
  return null;
}

function status() {
  return { now: M.now, max: MAX_PLAYERS, peak: M.peak, peakAt: M.peakAt, refused: M.refused, refusedToday: M.refusedToday,
    busy: !!(M.now && (M.now.players >= MAX_PLAYERS || M.strained >= 2)), upMin: Math.round((Date.now() - M.started) / 60000),
    mins: M.mins.concat(M.minAcc ? [{ t: M.minAcc.m * 60_000, p: M.minAcc.p, c: Math.round(M.minAcc.c / M.minAcc.n), l: M.minAcc.l }] : []) };
}

function startMonitor(io, ns) {
  M.ns = ns;
  io.engine.on("connection", (es) => es.on("packetCreate", (p) => { M.out++; if (typeof p.data === "string") M.outBytes += p.data.length; }));
  setTimeout(() => { try { sample(); } catch { /* ignore */ } }, 1000).unref();
}
function attachMonitor(socket) {
  socket.on("modStatus", (_msg, ack) => { if (typeof ack === "function" && isAdmin(socket)) ack(status()); });
}

module.exports = { startMonitor, attachMonitor, fullHouse, status, MAX_PLAYERS };
