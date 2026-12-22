// Buses screen: stops near a point, live arrivals and train disruptions (LTA DataMall).
// POST with a JSON body, so neither the position nor the stops someone uses
// end up in request logs. Nothing here is stored.
const express = require("express");
const router = express.Router();
const lta = require("./lta");

const STOPS_RADIUS_M = 500;
const STOPS_LIMIT = 10;
const MAX_ARRIVAL_STOPS = 5;

router.use((_req, res, next) => {
  if (!lta.configured()) return res.status(503).json({ error: "Bus times are not set up yet", code: "not_configured" });
  next();
});

// {"lat":1.3039,"lng":103.8318} -> { stops: [{ code, name, road, lat, lng, distanceM }], searchRadiusM }
router.post("/stops", async (req, res) => {
  const { lat, lng } = req.body ?? {};
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: "lat and lng must be numbers" });
  try {
    res.json({ stops: await lta.stopsNear(lat, lng, STOPS_RADIUS_M, STOPS_LIMIT), searchRadiusM: STOPS_RADIUS_M });
  } catch (err) {
    console.error("smoke: bus stops failed:", err.message);
    res.status(502).json({ error: "Couldn't load bus stops right now" });
  }
});

// {"stops":["09047"]} -> { now, arrivals: { "09047": [{ no, buses }] | null } }
// null: that stop's times couldn't be loaded. `now` lets the app count down
// correctly on a phone whose clock is off.
router.post("/arrivals", async (req, res) => {
  const codes = req.body?.stops;
  if (!Array.isArray(codes) || !codes.length || codes.length > MAX_ARRIVAL_STOPS || !codes.every((c) => typeof c === "string" && /^\d{5}$/.test(c))) {
    return res.status(400).json({ error: `stops must be 1 to ${MAX_ARRIVAL_STOPS} bus stop codes` });
  }
  const results = await Promise.all(
    codes.map((code) =>
      lta.arrivals(code).catch((err) => {
        console.error("smoke: bus arrivals failed:", err.message);
        return null;
      })
    )
  );
  if (results.every((r) => r === null)) return res.status(502).json({ error: "Couldn't load bus times right now" });
  res.json({ now: new Date().toISOString(), arrivals: Object.fromEntries(codes.map((c, i) => [c, results[i]])) });
});

// { disrupted, lines, messages }
router.get("/trains", async (_req, res) => {
  try {
    res.json(await lta.trains());
  } catch (err) {
    console.error("smoke: train alerts failed:", err.message);
    res.status(502).json({ error: "Couldn't load train alerts right now" });
  }
});

module.exports = router;
