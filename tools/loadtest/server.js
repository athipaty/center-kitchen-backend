// Load test: the Sigilheart game server on its own (only the /embervale socket namespace, no database), printing
// one line of stats every 2 s: CPU (share of one core), event loop delay, memory, players, messages and data sent.
// Run pinned to one CPU core to match the Render Standard plan:  taskset -c 0 node tools/loadtest/server.js 4100
const http = require("http");
const { Server } = require("socket.io");
const mongoose = require("mongoose");
const { monitorEventLoopDelay } = require("perf_hooks");
mongoose.set("bufferCommands", false); // no database here: lookups fail at once instead of waiting 10 s
const { attachEmbervale } = require("../../routes/embervale/socket");

const port = Number(process.argv[2]) || 4100;
const httpServer = http.createServer();
const io = new Server(httpServer, { cors: { origin: "*", methods: ["GET", "POST"] } });
attachEmbervale(io);

let pk = 0, bytes = 0;
io.engine.on("connection", (es) => es.on("packetCreate", (p) => { pk++; if (typeof p.data === "string") bytes += p.data.length; }));
const h = monitorEventLoopDelay({ resolution: 10 }); h.enable();
let cpu0 = process.cpuUsage(), t0 = Date.now();
setInterval(() => {
  const c = process.cpuUsage(cpu0), dt = (Date.now() - t0) / 1000; cpu0 = process.cpuUsage(); t0 = Date.now();
  const ns = io.of("/embervale");
  console.log(JSON.stringify({ t: Date.now(), players: ns.sockets.size, cpu: Math.round((c.user + c.system) / 1e4 / dt),
    lagP50: Math.round(h.percentile(50) / 1e6), lagP99: Math.round(h.percentile(99) / 1e6), lagMax: Math.round(h.max / 1e6),
    rssMB: Math.round(process.memoryUsage().rss / 1048576), outMsgS: Math.round(pk / dt), outKBs: Math.round(bytes / 1024 / dt) }));
  pk = 0; bytes = 0; h.reset();
}, 2000);
httpServer.listen(port, () => console.error("load-test server on " + port));
process.on("SIGINT", () => process.exit(0)); // a normal exit, so node --cpu-prof writes its profile
