// A small play summary per device and day, for every player (owner request, game v2.3.699).
//  POST /playday          today's totals from a game (no login, no names: a random id). Written over all day, kept 90 days.
//  POST /playday/forget   "Share play summary" was turned off: delete this device's rows (and its new-player notes).
//  socket "modPlay"       admins only: who comes back, where players stop, what gets used, how well the game runs.
const express = require("express");
const rateLimit = require("express-rate-limit");
const EmberPlayDay = require("../../models/embervale/EmberPlayDay");
const EmberJourney = require("../../models/embervale/EmberJourney");
const { isAdmin } = require("./mod");

const router = express.Router();
const DAY = 86400e3;
const thaiDay = (t) => new Date(t + 7 * 3600e3).toISOString().slice(0, 10);
const dayNo = (d) => Math.round(Date.parse(d + "T00:00:00Z") / DAY);
const clean = (t, n) => String(t ?? "").replace(/[^\w .+-]/g, "").slice(0, n);
const num = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || 0));
const int = (v, lo, hi) => Math.floor(num(v, lo, hi));
const ID = /^[a-z0-9]{16}$/, ISO = /^20\d\d-\d\d-\d\d$/;
const okDay = (d) => ISO.test(d) && Number.isFinite(dayNo(d));
const limiter = rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false, message: { error: "Too many" } });
// features the game counts (js/playstats.js)
const FEATS = ["party", "auto", "war", "inguild", "pet", "friends", "boss", "craft", "tame", "daily", "duel", "arena", "chat", "refine", "awaken", "fuse", "trade", "shopopen", "shopsold", "shopbuy", "mkpost", "mkbuy"];

function toRow(b, now) {
  if (!b || typeof b !== "object" || !ID.test(String(b.id || ""))) return null;
  const day = String(b.day || ""), today = dayNo(thaiDay(now));
  if (!okDay(day) || dayNo(day) > today + 1 || dayNo(day) < today - 2) return null; // a wrong clock, or old news
  let first = String(b.first || ""); if (!okDay(first) || dayNo(first) > dayNo(day) || dayNo(first) < today - 1500) first = day;
  const f = {}, w = {}, bf = b.f && typeof b.f === "object" ? b.f : {}, bw = b.w && typeof b.w === "object" ? b.w : {};
  for (const k of FEATS) { const n = int(bf[k], 0, 9999); if (n) f[k] = n; }
  for (const k of Object.keys(bw).slice(0, 40)) if (/^[a-z0-9]{1,16}$/.test(k)) { const n = int(bw[k], 0, 9999); if (n) w[k] = n; }
  const play = int(b.play, 0, 86400), fn = int(b.fn, 0, play), ln = int(b.ln, 0, play), d = b.dev && typeof b.dev === "object" ? b.dev : {};
  return { pid: String(b.id), day, at: new Date(now), first, old: !!b.old, ver: clean(b.v, 16), lv: int(b.lv, 0, 99), cls: clean(b.cls, 20), play, f, w,
    fps: num(b.fps, 0, 60), fn, ln, lo: int(b.lo, 0, ln), q3: int(b.q3, 0, ln), dev: { m: d.m ? 1 : 0, os: clean(d.os, 16), mem: num(d.mem, 0, 64), app: d.app ? 1 : 0 } };
}

router.post("/playday", limiter, async (req, res) => {
  try {
    const row = toRow(req.body, Date.now());
    if (!row) return res.status(400).json({ error: "bad summary" });
    const { pid, day, ...set } = row;
    const put = () => EmberPlayDay.updateOne({ pid, day }, { $set: set }, { upsert: true });
    try { await put(); } catch (e) { if (e && e.code === 11000) await put(); else throw e; } // two at the same moment
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Could not save" });
  }
});
router.post("/playday/forget", limiter, async (req, res) => {
  try {
    const b = req.body || {}, id = String(b.id || ""), jid = String(b.jid || "");
    if (ID.test(id)) await EmberPlayDay.deleteMany({ pid: id });
    if (/^[a-z0-9]{12,24}$/.test(jid)) await EmberJourney.deleteOne({ jid });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Could not delete" });
  }
});

// ---- the report (pure: rows in, numbers out; tested without a database) ----
const LV = [[1, 4], [5, 9], [10, 19], [20, 29], [30, 39], [40, 59], [60, 99]];
const lvBand = (l) => { const b = LV.find(([a, z]) => l >= a && l <= z); return b ? `Lv ${b[0]}-${b[1]}` : "Lv ?"; };
const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const verCmp = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0); return 0; };
function build(rows, days, now) {
  const today = dayNo(thaiDay(now)), from = today - days + 1;
  const ppl = new Map();
  for (const r of rows) {
    const n = dayNo(r.day); let p = ppl.get(r.pid);
    if (!p) ppl.set(r.pid, (p = { first: dayNo(r.first || r.day), old: r.old, last: -1, days: new Set(), play: 0 }));
    p.days.add(n); p.first = Math.min(p.first, n, dayNo(r.first || r.day)); if (r.old) p.old = true;
    if (n > p.last) { p.last = n; p.lv = r.lv; p.cls = r.cls; }
  }
  const all = [...ppl.values()], win = rows.filter((r) => dayNo(r.day) >= from), who = new Set(win.map((r) => r.pid));
  // came back: of the new players whose first day is at least N days ago, how many played on day N or later
  const back = [1, 7, 30].map((n) => { const c = all.filter((p) => !p.old && p.first <= today - n); return { n, of: c.length, c: c.filter((p) => p.last - p.first >= n).length }; });
  // players from before the summary: still here N days after we first saw them
  const oldBack = [1, 7, 30].map((n) => { const c = all.filter((p) => p.old && p.first <= today - n); return { n, of: c.length, c: c.filter((p) => p.last - p.first >= n).length }; });
  const daily = []; for (let d = from; d <= today; d++) { const x = rows.filter((r) => dayNo(r.day) === d); daily.push({ d: new Date(d * DAY).toISOString().slice(0, 10), n: x.length, fresh: x.filter((r) => !r.old && r.first === r.day).length, play: median(x.map((r) => r.play)) }); }
  // stopped: not seen for 7 days or more. By level, beside how many reached that level at all
  const gone = all.filter((p) => today - p.last >= 7), count = (list, key) => { const m = new Map(); for (const p of list) m.set(key(p), (m.get(key(p)) || 0) + 1); return m; };
  const gl = count(gone, (p) => lvBand(p.lv)), al = count(all, (p) => lvBand(p.lv));
  const stop = LV.map(([a, z]) => `Lv ${a}-${z}`).map((k) => ({ k, c: gl.get(k) || 0, of: al.get(k) || 0 }));
  const cls = [...count(all.filter((p) => p.last >= from), (p) => p.cls || "?").entries()].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, c]) => ({ k, c }));
  // features: how many players used it at all, and how many times on a day they did
  const feats = FEATS.map((k) => { const u = win.filter((r) => r.f && r.f[k]); return { k, c: new Set(u.map((r) => r.pid)).size, per: median(u.map((r) => r.f[k])) }; }).sort((a, b) => b.c - a.c);
  const wm = new Map(); for (const r of win) for (const k of Object.keys(r.w || {})) { if (!wm.has(k)) wm.set(k, new Set()); wm.get(k).add(r.pid); }
  const wins = [...wm.entries()].map(([k, s]) => ({ k, c: s.size })).sort((a, b) => b.c - a.c).slice(0, 24);
  // speed: rows with at least 2 measured minutes
  const sp = win.filter((r) => r.ln >= 120), speed = (list) => { const s = list.reduce((a, r) => a + r.ln, 0) || 1; return { n: list.length, fps: Math.round(median(list.filter((r) => r.fn >= 30).map((r) => r.fps))), lo: Math.round(list.reduce((a, r) => a + r.lo, 0) / s * 100), q3: Math.round(list.reduce((a, r) => a + r.q3, 0) / s * 100) }; };
  const group = (key) => { const m = new Map(); for (const r of sp) { const k = key(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return [...m.entries()].map(([k, l]) => ({ k, ...speed(l) })); };
  const byDev = group((r) => { const d = r.dev || {}; return (d.os || "Other") + (d.os === "Android" && d.mem ? ` ${d.mem} GB` : ""); }).sort((a, b) => b.n - a.n).slice(0, 12);
  const byVer = group((r) => r.ver || "?").sort((a, b) => verCmp(a.k, b.k)).slice(0, 8);
  return { days, n: who.size, total: all.length, back, oldBack, daily, gone: gone.length, stop, cls, feats, wins, speed: speed(sp), byDev, byVer, playMed: median(win.map((r) => r.play)) };
}
const MAX_ROWS = 60000;
let cache = null; // the report reads up to 90 days of rows: one answer serves for a minute
async function report(days) {
  if (cache && cache.days === days && Date.now() - cache.at < 60e3) return cache.r;
  const rows = await EmberPlayDay.find({}, { _id: 0, at: 0 }).sort({ day: -1 }).limit(MAX_ROWS).lean();
  const r = build(rows, days, Date.now()); r.capped = rows.length === MAX_ROWS;
  cache = { days, at: Date.now(), r };
  return r;
}
function attachPlay(socket) {
  socket.on("modPlay", async (msg, ack) => {
    try {
      if (typeof ack !== "function" || !isAdmin(socket)) return;
      ack(await report([1, 7, 14, 30].includes(Number(msg && msg.days)) ? Number(msg.days) : 7));
    } catch { try { ack({ err: "failed" }); } catch { /* */ } }
  });
}

module.exports = { playRouter: router, attachPlay, build, toRow, FEATS };
