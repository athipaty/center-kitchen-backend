// Load test bots: fake players that play like real ones, as far as the server can tell.
//   node tools/loadtest/bots.js <url> <how many> <first number> <ramp ms per bot>
// Each bot joins the "world" room, goes to an area (about a third in town, some in the capital, the rest spread over
// the fields), and switches every 10-30 s between standing (2 updates a second), walking (8) and fighting (12.5,
// with hits on the server's monsters). It sends the same update the game sends (about 0.5 KB) and sometimes chats.
// It asks for batched updates with only the changes (pb:2, game v2.3.127+); PB1=1 joins like v2.3.126 (whole updates
// in batches), LEGACY=1 like older games (one message per update).
// Every 5 s it prints: bots connected, messages and data received, how late other players' updates arrive
// in the same area (sent -> received, same machine clock; players elsewhere get a slim copy up to 1 s later by design), the ping round trip, disconnects, and this process's own event loop delay.
const { io } = require("socket.io-client");
const { monitorEventLoopDelay } = require("perf_hooks");
const [url = "http://127.0.0.1:4100", nArg = "100", firstArg = "0", rampArg = "20"] = process.argv.slice(2);
const N = Number(nArg), FIRST = Number(firstArg), RAMP = Number(rampArg);
const FIELDS = ["meadow", "woods", "deep1", "dunes", "crypt", "frost", "fen", "heights", "farms", "coast", "caldera", "molten1", "bramble", "amber", "mist", "thornmere", "crags", "glen", "marsh", "orchard"];
const CLS = ["swordsman", "mage", "archer", "acolyte", "thief", "merchant"];
// CROWD=meadow: everyone in one area and fighting most of the time (a world boss, a guild war)
const CROWD = process.env.CROWD || "";
const pickZone = (i) => { if (CROWD) return CROWD; const r = (i * 7919 % 100) / 100; if (r < 0.32) return "town"; if (r < 0.42) return "capital"; return FIELDS[Math.floor(Math.pow(Math.random(), 1.6) * FIELDS.length)]; };
const stats = { conn: 0, recv: 0, bytes: 0, delays: [], far: [], pings: [], drops: 0, errs: 0 };
const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };

function bot(k) {
  const id = "lt" + (FIRST + k).toString(36).padStart(6, "0");
  const s = io(url + "/embervale", { transports: ["websocket"], reconnection: false });
  const me = { zone: pickZone(FIRST + k), x: 600 + Math.random() * 1200, y: 500 + Math.random() * 800, mode: "idle", until: 0, hx: [], hi: 0, chat: [], ci: 0, mobs: null, tgt: -1 };
  let timer = null;
  s.on("connect", () => { stats.conn++; s.io.engine.on("data", (d) => { stats.bytes += d.length || d.byteLength || 0; }); s.emit("join", { room: "world", ...(process.env.LEGACY ? {} : { pb: process.env.PB1 ? 1 : process.env.PB2 ? 2 : 3 }) }); });
  s.on("connect_error", () => { stats.errs++; });
  s.on("disconnect", () => { stats.conn--; stats.drops++; clearTimeout(timer); });
  let srvDelta = false, prev = null, fullAt = 0;
  s.on("joined", (j) => { srvDelta = !process.env.PB1 && !process.env.LEGACY && j && j.pd === 1; prev = null; tick(); });
  const seen = new Map(); // peer -> what we have of their update (pb:2 batches bring only the changes)
  const onPeer = (m) => { if (!m || m.peer === s.id) return; let p = m.presence;
    if (m.pd) { const o = seen.get(m.peer); if (!o) return; p = Object.assign(o, m.pd); if (m._rm) for (const k of m._rm) delete p[k]; } else if (p) seen.set(m.peer, { ...p });
    const ts = p && p.ts; if (ts) (p.z === me.zone ? stats.delays : stats.far).push(Date.now() - ts); };
  s.on("left", (m) => m && seen.delete(m.peer));
  s.on("peer", (m) => { stats.recv++; onPeer(m); });
  s.on("peers", (b) => { stats.recv++; if (b && Array.isArray(b.p)) for (const m of b.p) { if (b.f === 1 && m.presence && m.presence.z === me.zone && seen.has(m.peer)) continue; onPeer(m); } });
  s.on("mobs", (m) => { stats.recv++; if (m && Array.isArray(m.mb) && m.z === me.zone) me.mobs = m.mb; });
  for (const ev of ["wboss", "chat", "party", "joined"]) s.on(ev, () => { stats.recv++; });
  setInterval(() => { const t = Date.now(); s.emit("pingc", t, (b) => { if (typeof b === "number") stats.pings.push(Date.now() - b); }); }, 2000 + Math.random() * 500);
  function tick() {
    const now = Date.now();
    if (now > me.until) { const r = Math.random(); me.mode = CROWD ? (r < 0.8 ? "fight" : "walk") : r < 0.35 ? "idle" : r < 0.75 || me.zone === "town" || me.zone === "capital" ? "walk" : "fight"; me.until = now + 10000 + Math.random() * 20000; me.tgt = -1; }
    if (me.mode === "walk") { me.x += (Math.random() - 0.5) * 40; me.y += (Math.random() - 0.5) * 40; }
    if (me.mode === "fight" && me.mobs) {
      if (me.tgt < 0 || !me.mobs[me.tgt] || me.mobs[me.tgt][3] & 1) { const live = me.mobs.map((m, i) => [m, i]).filter(([m]) => !(m[3] & 1)); me.tgt = live.length ? live[Math.floor(Math.random() * live.length)][1] : -1; }
      const m = me.mobs[me.tgt]; if (m) { me.x = m[0] + 30; me.y = m[1]; me.hx.push({ i: ++me.hi, m: me.tgt, d: 40 + Math.floor(Math.random() * 60) }); if (me.hx.length > 6) me.hx.shift(); }
    }
    if (Math.random() < 0.004) { me.chat.push({ i: ++me.ci, t: "hello from the load test " + me.ci }); if (me.chat.length > 3) me.chat.shift(); }
    const walking = me.mode !== "idle";
    const pres = { v: 1, dz: process.env.PB1 || process.env.LEGACY ? 1 : 2, n: "Bot" + (FIRST + k), c: CLS[k % CLS.length], z: me.zone, x: Math.round(me.x), y: Math.round(me.y), f: 1, b: 0, lk: "a3b2c1d0e4", rb: 0, j3: 0, bt: 0,
      lv: 20 + (k % 60), pg: 60, mv: walking ? 1 : 0, sp: 150, ...(walking ? { vx: 120, vy: -40, wp: [[Math.round(me.x + 80), Math.round(me.y - 20)]] } : {}), st: 0, d: 0,
      w: "sword3", h: "ribbon", fg: null, mg: null, sh: "boots2", ar: "mail2", hp: 87, mh: 2400, df: 60, fl: 90, ch: me.chat, em: null, id, zt: 0, vd: null, hd: 0,
      hx: me.mode === "fight" ? me.hx : [], ...(me.tgt >= 0 && me.mode === "fight" ? { tg: me.tgt } : {}), ti: "Wanderer", ts: Date.now() };
    // like the game (v2.3.127): only the fields that changed, a whole update every 5 s
    if (srvDelta && prev && now - fullAt < 5000) { const cur = {}, d = { pd: 1 }; for (const k in pres) { cur[k] = JSON.stringify(pres[k]); if (k === "ts" || cur[k] !== prev[k]) d[k] = pres[k]; }
      const rm = Object.keys(prev).filter((k) => !(k in cur)); if (rm.length) d._rm = rm; prev = cur; s.emit("presence", d); }
    else { prev = {}; for (const k in pres) prev[k] = JSON.stringify(pres[k]); fullAt = now; s.emit("presence", pres); }
    timer = setTimeout(tick, me.mode === "idle" ? 500 : me.mode === "walk" ? 125 : 80);
  }
}
for (let k = 0; k < N; k++) setTimeout(() => bot(k), k * RAMP);
const h = monitorEventLoopDelay({ resolution: 10 }); h.enable();
let last = Date.now();
setInterval(() => {
  const dt = (Date.now() - last) / 1000; last = Date.now();
  console.log(JSON.stringify({ t: Date.now(), conn: stats.conn, recvS: Math.round(stats.recv / dt), inKBs: Math.round(stats.bytes / 1024 / dt),
    dlyP50: pct(stats.delays, 0.5), dlyP95: pct(stats.delays, 0.95), dlyP99: pct(stats.delays, 0.99), farP95: pct(stats.far, 0.95), pingP50: pct(stats.pings, 0.5), pingP95: pct(stats.pings, 0.95),
    drops: stats.drops, errs: stats.errs, selfLagP99: Math.round(h.percentile(99) / 1e6) }));
  stats.recv = 0; stats.bytes = 0; stats.delays = []; stats.far = []; stats.pings = []; h.reset();
}, 5000);
