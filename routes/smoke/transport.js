// Buses screen: stops near a point, live arrivals and train disruptions (LTA DataMall).
// POST with a JSON body, so neither the position nor the stops someone uses
// end up in request logs. Only a bus alert is
// stored, until it's sent (busAlerts.js).
const express = require("express");
const rateLimit = require("express-rate-limit");
const router = express.Router();
const { gunzipSync } = require("zlib");
const lta = require("./lta");
const rail = require("./rail");
const { tripsToStop } = require("./toStop");
const onemap = require("./onemap");

const STOPS_RADIUS_M = 500;
const STOPS_LIMIT = 10;
const MAX_ARRIVAL_STOPS = 15; // 10 pinned buses and 5 open stops

// Counted apart from the rest of the API, and generously: on mobile data many
// phones share one address, and these answers come from memory.
router.use(rateLimit({ windowMs: 60_000, max: 1500, standardHeaders: true, legacyHeaders: false, message: { error: "Too many requests — slow down" } }));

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

// Every stop, zipped, for the app to keep: [[code, name, road, lat, lng]]. The
// phone then finds and searches stops without asking the server.
function sendPacked(req, res, { etag, gzip }) {
  res.set({ ETag: etag, "Cache-Control": "public, max-age=86400", Vary: "Accept-Encoding" });
  if (req.headers["if-none-match"] === etag) return res.status(304).end();
  if (!req.acceptsEncodings("gzip")) return res.type("json").send(gunzipSync(gzip));
  res.set({ "Content-Type": "application/json; charset=utf-8", "Content-Encoding": "gzip" }).end(gzip);
}
router.get("/stop-list", async (req, res) => {
  try {
    sendPacked(req, res, await lta.packedStops());
  } catch (err) {
    console.error("smoke: bus stop list failed:", err.message);
    res.status(502).json({ error: "Couldn't load bus stops right now" });
  }
});

// {"stops":["09047"]} -> { now, arrivals: { "09047": [{ no, to, buses }] | null }, ages: { "09047": 4 } }
// null: that stop's times couldn't be loaded. `ages`: seconds since LTA gave them. `now` lets the app count down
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
  const now = Date.now();
  res.json({
    now: new Date(now).toISOString(),
    arrivals: Object.fromEntries(codes.map((c, i) => [c, results[i]?.services ?? null])),
    ages: Object.fromEntries(codes.flatMap((c, i) => (results[i] ? [[c, Math.round((now - results[i].at) / 1000)]] : []))),
  });
});

// {"no":"143"} -> { no, directions: [[{ code, name, first, last }]] }. `first` and
// `last`: "HHMM" on [weekdays, Saturday, Sunday and public holidays], or null.
router.post("/route", async (req, res) => {
  const no = req.body?.no;
  if (typeof no !== "string" || !/^[0-9A-Z]{1,6}$/i.test(no)) return res.status(400).json({ error: "no must be a bus number" });
  try {
    const directions = await lta.route(no);
    if (!directions) return res.status(404).json({ error: "Bus not found", code: "unknown_bus" });
    res.json({ no, directions });
  } catch (err) {
    console.error("smoke: bus route failed:", err.message);
    res.status(502).json({ error: "Couldn't load the route right now" });
  }
});

// Buses that go from one of the stops near you to one of the stops near where you
// want to be: {"from":["09023"],"to":["84009"]} -> { buses } (see lta.direct).
const MAX_DIRECT_STOPS = 20;
router.post("/direct", async (req, res) => {
  const { from, to } = req.body ?? {};
  const valid = (codes) => Array.isArray(codes) && codes.length > 0 && codes.length <= MAX_DIRECT_STOPS && codes.every((c) => typeof c === "string" && /^\d{5}$/.test(c));
  if (!valid(from) || !valid(to)) return res.status(400).json({ error: `from and to must be 1 to ${MAX_DIRECT_STOPS} bus stop codes` });
  try {
    res.json({ buses: await lta.direct(from, to) });
  } catch (err) {
    console.error("smoke: direct buses failed:", err.message);
    res.status(502).json({ error: "Couldn't load the routes right now" });
  }
});

router.use("/alerts", require("./busAlerts"));

// Ways to go by bus, MRT and on foot, leaving now, the first to arrive on top.
// {"from":{"lat":1.35,"lng":103.84},"to":{...}} -> { now, trips: [{ start, end, walkM, fare, legs }] } (see onemap.js)
// `busOnly`: no trains. `stop`: the code of a bus stop at `to`; only ways whose last bus stops there
// itself (see toStop.js). `approx` on a trip: the wait and ride of the last bus are estimates.
const planLimiter = rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false, message: { error: "Too many trips. Try again in a minute.", code: "busy" } });
const inSingapore = (p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lng) && p.lat > 1.15 && p.lat < 1.48 && p.lng > 103.59 && p.lng < 104.1;
router.post("/plan", planLimiter, async (req, res) => {
  const { from, to, busOnly, stop } = req.body ?? {};
  if (stop !== undefined && !/^\d{5}$/.test(stop)) return res.status(400).json({ error: "stop must be a bus stop code" });
  if (!inSingapore(from) || !inSingapore(to)) return res.status(400).json({ error: "from and to must be points in Singapore" });
  if (!onemap.configured()) return res.status(503).json({ error: "Trips are not set up yet", code: "not_configured" });
  try {
    if (stop) {
      const trips = await tripsToStop({ lat: from.lat, lng: from.lng }, String(stop), busOnly === true);
      if (!trips) return res.status(404).json({ error: "Bus stop not found", code: "unknown_stop" });
      return res.json({ now: Date.now(), trips });
    }
    const trips = await onemap.planTrips({ lat: from.lat, lng: from.lng }, { lat: to.lat, lng: to.lng }, busOnly === true);
    res.json({ now: Date.now(), trips });
  } catch (err) {
    console.error("smoke: trips failed:", err.message);
    res.status(err.busy ? 503 : 502).json({ error: "Couldn't plan a trip right now", ...(err.busy && { code: "busy" }) });
  }
});

// Every bus with its stops, for scripts/build-bus-lines.js in the app's repository:
// { "13": [["55509", ...]] }, one list per direction.
router.get("/route-list", async (_req, res) => {
  try {
    res.set("Cache-Control", "public, max-age=3600").json(await lta.routeList());
  } catch (err) {
    console.error("smoke: route list failed:", err.message);
    res.status(502).json({ error: "Couldn't load the bus routes right now" });
  }
});

// MRT and LRT stations and timetable, zipped, for the app to keep (see rail.js).
router.get("/rail/network", async (req, res) => {
  try {
    sendPacked(req, res, await rail.network());
  } catch (err) {
    console.error("smoke: train timetable failed:", err.message);
    res.status(502).json({ error: "Couldn't load the train timetable right now" });
  }
});

// { trains: { disrupted, lines, messages } | null, crowd: { EW13: "l" } | null, lifts: [["NE12", "Exit B"]] | null }
router.get("/rail/status", async (_req, res) => {
  res.set("Cache-Control", "public, max-age=60");
  res.json(await rail.status());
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
