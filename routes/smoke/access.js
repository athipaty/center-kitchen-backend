// "Can a wheelchair get in?": people's answers about places (RideSoon's
// "Wheelchair" setting). Shown to others once 2 people agree and most do.
const express = require("express");
const rateLimit = require("express-rate-limit");
const SmokeAccessVote = require("../../models/smoke/SmokeAccessVote");
const { deviceHash } = require("./lib");

const router = express.Router();
const SHOW_AT = 2;
const SAME_M = 60; // the same place, from maps that put it a little differently
const KEEP_MS = 5 * 60_000;
const MAX_VOTES = 50_000;

const voteLimiter = rateLimit({ windowMs: 60 * 60_000, max: 60, standardHeaders: true, legacyHeaders: false, message: { error: "Too many answers. Try again later." } });
const metresBetween = (a, b) => Math.hypot((a.lat - b.lat) * 110_574, (a.lng - b.lng) * 111_290); // in Singapore

// Votes, newest first -> [[key, lat, lng, value, people]], only where enough agree.
function summary(votes) {
  const places = new Map(); // key -> places of that name
  for (const v of votes) {
    if (!places.has(v.key)) places.set(v.key, []);
    const same = places.get(v.key);
    let place = same.find((p) => metresBetween(p, v) < SAME_M);
    if (!place) same.push((place = { key: v.key, lat: v.lat, lng: v.lng, by: new Map() }));
    if (!place.by.has(v.device)) place.by.set(v.device, v.value);
  }
  return [...places.values()].flat().flatMap(({ key, lat, lng, by }) => {
    const count = [0, 0, 0, 0];
    for (const value of by.values()) count[value]++;
    const value = count.indexOf(Math.max(...count));
    return count[value] >= SHOW_AT && count[value] * 2 > by.size ? [[key, lat, lng, value, count[value]]] : [];
  });
}

let kept = { at: 0, promise: null };
function list() {
  if (kept.promise && Date.now() - kept.at < KEEP_MS) return kept.promise;
  const promise = SmokeAccessVote.find().sort({ at: -1 }).limit(MAX_VOTES).select("-_id device key lat lng value").lean().then(summary);
  promise.catch(() => kept.promise === promise && (kept = { at: 0, promise: null }));
  kept = { at: Date.now(), promise };
  return promise;
}

// -> { places: [[key, lat, lng, value, people]] }
router.get("/", async (_req, res) => {
  try {
    res.json({ places: await list() });
  } catch (err) {
    console.error("smoke: wheelchair answers failed:", err.message);
    res.status(500).json({ error: "Couldn't load the answers right now" });
  }
});

// {"key":"bedokmall","lat":1.3249,"lng":103.9295,"value":1}; answering again changes the answer.
router.post("/vote", voteLimiter, async (req, res) => {
  const device = deviceHash(req);
  if (!device) return res.status(400).json({ error: "Missing device id" });
  const { key, lat, lng, value } = req.body ?? {};
  const inSingapore = typeof lat === "number" && typeof lng === "number" && lat > 1.15 && lat < 1.48 && lng > 103.59 && lng < 104.1;
  if (typeof key !== "string" || !/^[\p{L}\p{N}]{2,80}$/u.test(key) || !inSingapore || ![1, 2, 3].includes(value)) return res.status(400).json({ error: "key, lat, lng and value (1 to 3) are needed" });
  try {
    const _id = `${device}:${key}:${lat.toFixed(3)}:${lng.toFixed(3)}`;
    await SmokeAccessVote.updateOne({ _id }, { $set: { device, key, lat, lng, value, at: new Date() } }, { upsert: true });
    kept = { at: 0, promise: null };
    res.json({ ok: true });
  } catch (err) {
    console.error("smoke: wheelchair answer failed:", err.message);
    res.status(500).json({ error: "Couldn't save your answer right now" });
  }
});

module.exports = router;
module.exports.summary = summary;
