// New players' first days (owner request, game v2.3.567): why do new players come in and leave?
//  POST /journey   a new player's game sends what happened (small batches while playing, and one when the game is
//                  closed or hidden). No login, no names: a random id per new device. Only the first 3 days are kept
//                  per player, and rows delete themselves after 30 days (models/embervale/EmberJourney.js).
//  socket "modJourney" (admins): the report for the admin window's "New players" tab: how far new players got, where
//                  they stopped, what was on screen, the quick question's answers, devices, load times and errors;
//                  with {id} one player's timeline.
const express = require("express");
const rateLimit = require("express-rate-limit");
const EmberJourney = require("../../models/embervale/EmberJourney");
const { isAdmin } = require("./mod");

const router = express.Router();
const TRACK_DAYS = 3.5;          // the game stops after 3 days; a little slack for clocks
const KEEP_STEPS = 1200;         // the most recent events per player
const clean = (t, n) => String(t ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, n);
const num = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.floor(Number(v) || 0)));
const KEY = /^[a-z0-9_.:-]{1,24}$/;
const thaiDay = (t) => new Date(t + 7 * 3600e3).toISOString().slice(0, 10);
const limiter = rateLimit({ windowMs: 60_000, max: 40, standardHeaders: true, legacyHeaders: false, message: { error: "Too many" } });
const MOODS = ["good", "ok", "bad", "skip"];
const REASONS = ["hard", "confusing", "lag", "boring", "bugs", "controls", "small", "other"];

function cleanDev(d) {
  if (!d || typeof d !== "object") return null;
  return { m: d.m ? 1 : 0, os: clean(d.os, 16), br: clean(d.br, 16), w: num(d.w, 0, 10000), h: num(d.h, 0, 10000), app: d.app ? 1 : 0, lang: clean(d.lang, 8), mem: num(d.mem, 0, 64), cores: num(d.cores, 0, 128), touch: d.touch ? 1 : 0 };
}
function cleanQ(q) {
  if (!q || typeof q !== "object") return null;
  return { t: new Date(), why: clean(q.why, 12), lv: num(q.lv, 0, 99), cls: clean(q.cls, 20), zone: clean(q.zone, 24), panel: clean(q.panel, 24), title: q.title ? 1 : 0, dead: q.dead ? 1 : 0,
    vis: num(q.vis, 0, 1e6), last: (Array.isArray(q.last) ? q.last : []).slice(0, 5).map((k) => clean(k, 24)), quest: clean(q.quest, 40), net: clean(q.net, 16), fps: num(q.fps, 0, 240),
    idle: num(q.idle, 0, 1e6), hp: num(q.hp, 0, 100), recentDeaths: num(q.rd, 0, 99) };
}

router.post("/journey", limiter, async (req, res) => {
  try {
    const b = req.body || {};
    const jid = String(b.id || "");
    if (!/^[a-z0-9]{12,24}$/.test(jid)) return res.status(400).json({ error: "bad id" });
    const now = Date.now();
    const evs = (Array.isArray(b.ev) ? b.ev : []).slice(0, 80).filter((e) => e && KEY.test(String(e.k || ""))).map((e) => ({
      k: String(e.k), t: new Date(Math.min(now, Math.max(now - 4 * 86400e3, Number(e.t) || now))),
      d: typeof e.d === "object" && e.d ? clean(JSON.stringify(e.d), 120) : clean(e.d, 80), s: num(b.s, 0, 9999) }));
    const doc = await EmberJourney.findOne({ jid }, { first: 1, flags: 1, visits: 1, old: 1 }).lean();
    if (doc && now - new Date(doc.first).getTime() > TRACK_DAYS * 86400e3) return res.json({ ok: true, done: true });
    if (doc && doc.old) return res.json({ ok: true, done: true });
    const set = { last: new Date(now), ver: clean(b.v, 16) };
    const max = {}, add = new Set();
    const keys = new Set(evs.map((e) => e.k));
    if (keys.has("title")) add.add("title");
    if (keys.has("start")) add.add("start");
    if (keys.has("poll")) add.add("poll");
    const lv = num(b.lv, 0, 99), kills = num(b.kills, 0, 1e7), deaths = num(b.deaths, 0, 1e6), play = num(b.play, 0, 1e7), errs = num(b.errs, 0, 1e5), visits = num(b.s, 0, 9999);
    if (lv) { max.lv = lv; for (const L of [2, 5, 10, 20]) if (lv >= L) add.add("lv" + L); }
    if (kills) { max.kills = kills; add.add("kill1"); }
    if (deaths) { max.deaths = deaths; add.add("death1"); }
    if (play) { max.play = play; if (play >= 300) add.add("min5"); if (play >= 1200) add.add("min20"); if (play >= 3600) add.add("min60"); }
    if (errs) max.errs = errs;
    if (visits) { max.visits = visits; if (visits >= 2) add.add("back"); }
    if (b.cls) { set.cls = clean(b.cls, 20); if (set.cls !== "novice") add.add("job"); }
    if (b.zone) set.zone = clean(b.zone, 24);
    if (b.mood && MOODS.includes(b.mood)) set.mood = b.mood;
    if (Array.isArray(b.reasons)) set.reasons = b.reasons.filter((r) => REASONS.includes(r)).slice(0, 8);
    if (keys.has("old")) set.old = true;
    const dev = cleanDev(b.dev); if (dev) set.dev = dev;
    if (b.load) set.loadMs = num(b.load, 0, 600000);
    const q = cleanQ(b.q); if (q) set.q = q;
    const upd = { $set: set, $setOnInsert: { first: new Date(now) }, $addToSet: { days: thaiDay(now) } };
    if (Object.keys(max).length) upd.$max = max;
    if (evs.length) upd.$push = { steps: { $each: evs, $slice: -KEEP_STEPS } };
    if (add.size) upd.$addToSet.flags = { $each: [...add] };
    await EmberJourney.updateOne({ jid }, upd, { upsert: true });
    // a second calendar day of play
    if (doc && !(doc.flags || []).includes("day2")) await EmberJourney.updateOne({ jid, "days.1": { $exists: true } }, { $addToSet: { flags: "day2" } });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Could not save" });
  }
});

// ---- the report ----
const FUNNEL = [
  ["all", "Opened the game"], ["title", "Saw the title screen"], ["start", "Started playing a hero"], ["kill1", "Defeated a first monster"],
  ["lv2", "Reached Lv 2"], ["min5", "Played 5 minutes"], ["lv5", "Reached Lv 5"], ["min20", "Played 20 minutes"], ["lv10", "Reached Lv 10"],
  ["job", "Took a job"], ["back", "Came back for another visit"], ["day2", "Played on a second day"],
];
const top = (m, n = 8) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, c]) => ({ k, c }));
const inc = (m, k) => { if (k !== undefined && k !== null && k !== "") m.set(k, (m.get(k) || 0) + 1); };
const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

// (game v2.3.667) one person, two rows: a link tapped in Facebook or Messenger opens in that app's own small browser, and
// the player then moves to Chrome or Safari, which counts as a second new device. From v2.3.667 the "Open in browser"
// button carries the id along; this pairs the rest (older rows, or opened from the app's own menu): a chat-app row that
// never started a hero, and a browser row on the same kind of device first seen from 1 minute before to 10 minutes after.
// Each row pairs once, nearest in time first. It is a guess: the report says how many were paired.
const PAIR_BEFORE = 60e3, PAIR_AFTER = 10 * 60e3;
function sameDevice(a, b) {
  if (!a.os || a.os !== b.os || !a.w || !b.w) return false;
  for (const k of ["mem", "cores"]) if (a[k] && b[k] && a[k] !== b[k]) return false;
  return a.w === b.w || a.w === b.h || a.h === b.w; // the last two: turned sideways in between
}
function pairRows(rows) {
  const at = (r) => new Date(r.first).getTime(), started = (r) => (r.flags || []).includes("start");
  const inapp = rows.filter((r) => r.dev && r.dev.br === "In-app" && !started(r));
  const brow = rows.filter((r) => r.dev && r.dev.br && r.dev.br !== "In-app").sort((a, b) => at(a) - at(b));
  const times = brow.map(at), pairs = [];
  for (const a of inapp) {
    const t0 = at(a);
    let lo = 0, hi = times.length; // the first browser row in the window (rows can be thousands)
    while (lo < hi) { const m = (lo + hi) >> 1; if (times[m] < t0 - PAIR_BEFORE) lo = m + 1; else hi = m; }
    for (let i = lo; i < brow.length && times[i] <= t0 + PAIR_AFTER; i++) if (sameDevice(a.dev, brow[i].dev)) pairs.push([Math.abs(times[i] - t0), a, brow[i]]);
  }
  pairs.sort((x, y) => x[0] - y[0]);
  const gone = new Set(), used = new Map();
  for (const [, a, b] of pairs) if (!gone.has(a) && !used.has(b)) { gone.add(a); used.set(b, a); }
  const out = rows.filter((r) => !gone.has(r)).map((r) => {
    const a = used.get(r);
    return a ? { ...r, first: at(a) < at(r) ? a.first : r.first, flags: [...new Set([...(r.flags || []), ...(a.flags || []).filter((f) => f === "title")])], paired: 1 } : r;
  });
  // a returning player's browser row is left out of the report, and so is the chat-app row that led to it
  return { rows: out.filter((r) => !r.old), paired: [...used.keys()].filter((r) => !r.old).length };
}

async function report(days) {
  const since = new Date(Date.now() - days * 86400e3);
  const found = await EmberJourney.find({ first: { $gte: since } }, { steps: 0 }).sort({ first: -1 }).limit(5000).lean();
  const { rows, paired } = pairRows(found);
  const n = rows.length, funnel = FUNNEL.map(([k, label]) => ({ k, label, c: k === "all" ? n : rows.filter((r) => (r.flags || []).includes(k)).length }));
  // who left: no visit in the last 30 minutes and never came back; grouped by the furthest step they reached
  const cut = Date.now() - 30 * 60000, gone = rows.filter((r) => new Date(r.last).getTime() < cut && !(r.flags || []).includes("back"));
  const stopAt = new Map(), zone = new Map(), panel = new Map(), lastK = new Map(), why = new Map(), quest = new Map();
  let titleQuit = 0, deadQuit = 0, lagQuit = 0, netQuit = 0, idleQuit = 0, errQuit = 0;
  for (const r of gone) {
    const f = r.flags || []; let st = "Opened the game"; for (const [k, label] of FUNNEL) if (k !== "all" && f.includes(k) && !["back", "day2"].includes(k)) st = label;
    inc(stopAt, st);
    const q = r.q || {};
    inc(zone, q.zone); inc(panel, q.panel || (q.title ? "(title screen)" : "(no window open)")); inc(why, q.why); inc(quest, q.quest);
    for (const k of q.last || []) inc(lastK, k);
    if (q.title) titleQuit++; if (q.dead || q.recentDeaths >= 2) deadQuit++; if (q.fps && q.fps < 25) lagQuit++; if (q.net && q.net !== "online") netQuit++; if (q.idle >= 90) idleQuit++; if (r.errs) errQuit++;
  }
  const mood = new Map(), reason = new Map(), dev = new Map(), os = new Map(), app = new Map();
  const loads = [], plays = [];
  for (const r of rows) {
    inc(mood, r.mood); for (const x of r.reasons || []) inc(reason, x);
    const d = r.dev || {}; inc(dev, d.m ? "Phone / tablet" : "Computer"); inc(os, d.os); inc(app, d.app ? "Installed app" : "Browser");
    if (r.loadMs) loads.push(r.loadMs); if (r.play) plays.push(r.play);
  }
  const recent = rows.slice(0, 60).map((r) => ({ jid: r.jid, first: r.first, last: r.last, visits: r.visits, play: r.play, lv: r.lv, cls: r.cls, zone: r.zone, kills: r.kills, deaths: r.deaths, errs: r.errs,
    mood: r.mood, reasons: r.reasons, dev: r.dev, q: r.q, flags: r.flags, paired: r.paired }));
  return {
    days, n, paired, funnel, gone: gone.length,
    stopAt: top(stopAt, 12), zones: top(zone), panels: top(panel), lastKeys: top(lastK, 10), why: top(why), quests: top(quest, 6),
    signs: { titleQuit, deadQuit, lagQuit, netQuit, idleQuit, errQuit },
    mood: top(mood), reasons: top(reason), dev: top(dev), os: top(os), app: top(app),
    loadMed: median(loads), loadSlow: loads.filter((x) => x > 15000).length, playMed: median(plays), recent,
  };
}

function attachJourney(socket) {
  // "modJourney" for admins; "pubJourney" (owner request, game v2.3.568: the /tingtong chat command) the same
  // read-only report for anyone: it holds no names or emails, only random ids. At most one request every 3 s.
  let pubT = 0;
  const handle = async (msg, ack, pub) => {
    try {
      if (typeof ack !== "function") return;
      if (!pub && !isAdmin(socket)) return;
      if (pub) { const now = Date.now(); if (now - pubT < 3000) return ack({ err: "slow down" }); pubT = now; }
      if (msg && typeof msg.id === "string" && /^[a-z0-9]{12,24}$/.test(msg.id)) {
        const r = await EmberJourney.findOne({ jid: msg.id }).lean();
        return ack(r ? { one: r } : { err: "not found" });
      }
      const days = [1, 3, 7, 14, 30].includes(Number(msg && msg.days)) ? Number(msg.days) : 7;
      ack(await report(days));
    } catch { try { ack({ err: "failed" }); } catch { /* */ } }
  };
  socket.on("modJourney", (msg, ack) => handle(msg, ack, false));
  socket.on("pubJourney", (msg, ack) => handle(msg, ack, true));
}

module.exports = { journeyRouter: router, attachJourney, report, pairRows };
