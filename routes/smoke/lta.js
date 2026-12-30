// LTA DataMall: bus stops, live bus arrivals and train disruptions for Smoke Finder.
// Needs LTA_ACCOUNT_KEY (free: https://datamall.lta.gov.sg, "Request for API Access").
const zlib = require("zlib");
const { createHash } = require("crypto");
const mongoose = require("mongoose");

const API = "https://datamall2.mytransport.sg/ltaodataservice";
const PAGE = 500; // DataMall returns lists 500 at a time
const PAGES_AT_ONCE = 4;
const MAX_PAGES = 40; // about 5,200 stops today; a stop for a runaway loop
const STOPS_TTL_MS = 24 * 3_600_000;
const STOPS_RETRY_MS = 60_000; // wait this long after a failed refresh
const ARRIVALS_TTL_MS = 20_000; // LTA refreshes about every 20 seconds
const ARRIVALS_SLOW_TTL_MS = 60_000; // once most of the day's calls are used
const ARRIVALS_KEEP_MS = 180_000; // how old an answer may be when LTA fails
const ARRIVALS_TIMEOUT_MS = 6_000;
const ARRIVALS_RETRY_MS = 5_000;
const ARRIVALS_CACHE_MAX = 6000; // more than there are stops
const ARRIVALS_AT_ONCE = 40;
const ARRIVALS_WAITING_MAX = 400;
const CALLS_SOFT_LIMIT = 7_000_000; // LTA allows 10 million calls a day
const TRAINS_TTL_MS = 60_000;

const configured = () => Boolean(process.env.LTA_ACCOUNT_KEY);

async function get(path, params = {}, timeoutMs = 10_000) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API}/${path}${query ? `?${query}` : ""}`, {
    headers: { AccountKey: process.env.LTA_ACCOUNT_KEY, accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`LTA ${path} failed (${res.status})`);
  return res.json();
}

// ---- Bus stops ----
// The whole list is kept in memory and in MongoDB, and refreshed daily. Smoking
// checks use it too, so it must be there straight after a restart and when LTA
// is down: an answer must not change just because the list couldn't be loaded.
const stored = () => mongoose.connection.db.collection("smokebusstops");
let stopsCache = { until: 0, list: null };
let refreshing = null;
let starting = null;

async function loadStops() {
  const list = [];
  for (let page = 0; page < MAX_PAGES; page += PAGES_AT_ONCE) {
    const bodies = await Promise.all(
      Array.from({ length: PAGES_AT_ONCE }, (_, i) => get("BusStops", { $skip: String((page + i) * PAGE) }))
    );
    for (const { value } of bodies) {
      if (!Array.isArray(value)) throw new Error("LTA BusStops: unexpected answer");
      for (const s of value) {
        const lat = Number(s.Latitude);
        const lng = Number(s.Longitude);
        if (lat && lng) list.push({ code: s.BusStopCode, name: s.Description, road: s.RoadName, lat, lng });
      }
    }
    if (bodies.some((b) => b.value.length < PAGE)) break;
  }
  if (!list.length) throw new Error("LTA BusStops: empty list");
  return list;
}

const refreshStops = () =>
  (refreshing ??= loadStops()
    .then(async (list) => {
      stopsCache = { until: Date.now() + STOPS_TTL_MS, list };
      await stored()
        .replaceOne({ _id: "current" }, { at: Date.now(), list }, { upsert: true })
        .catch((err) => console.error("smoke: couldn't store the bus stop list:", err.message));
      return list;
    })
    .catch((err) => {
      stopsCache.until = Date.now() + STOPS_RETRY_MS;
      throw err;
    })
    .finally(() => {
      refreshing = null;
    }));

async function firstStops() {
  const doc = await stored().findOne({ _id: "current" }).catch(() => null);
  if (doc?.list?.length) {
    stopsCache = { until: doc.at + STOPS_TTL_MS, list: doc.list };
    return doc.list;
  }
  if (Date.now() < stopsCache.until) throw new Error("LTA BusStops: failed a moment ago");
  return refreshStops();
}

async function allStops() {
  if (!stopsCache.list) {
    return (starting ??= firstStops().finally(() => {
      starting = null;
    }));
  }
  // Old list: answer from it now, and fetch the new one in the background.
  if (Date.now() >= stopsCache.until) refreshStops().catch((err) => console.error("smoke: keeping the old bus stop list:", err.message));
  return stopsCache.list;
}

// The whole list for the app, which then finds and searches stops by itself.
// Zipped once per list, not per request: { etag, gzip } of [[code, name, road, lat, lng]].
let packed = { list: null };
async function packedStops() {
  const list = await allStops();
  if (packed.list !== list) {
    const json = JSON.stringify(list.map((s) => [s.code, s.name, s.road, Number(s.lat.toFixed(6)), Number(s.lng.toFixed(6))]));
    packed = { list, gzip: zlib.gzipSync(json, { level: 9 }), etag: `"${createHash("sha1").update(json).digest("hex")}"` };
  }
  return packed;
}

// Nearest first: [{ code, name, road, lat, lng, distanceM }]
async function stopsNear(lat, lng, metres, limit = Infinity) {
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  return (await allStops())
    .map((s) => ({ ...s, distanceM: Math.round(Math.hypot((s.lng - lng) * kx, (s.lat - lat) * 110574)) }))
    .filter((s) => s.distanceM <= metres)
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, limit);
}

// ---- Arrivals ----
// Everyone looking at a stop shares one answer, so the calls to LTA depend on
// how many stops are being watched, never on how many people watch them.
const arrivalsCache = new Map(); // stop code -> { at, services, pending, retryAt }
const calls = { day: "", n: 0 };
let running = 0;
const waiting = [];

// At most ARRIVALS_AT_ONCE calls to LTA at a time; the rest wait their turn.
async function limited(task) {
  if (running >= ARRIVALS_AT_ONCE) {
    if (waiting.length >= ARRIVALS_WAITING_MAX) throw new Error("LTA BusArrival: too many stops waiting");
    await new Promise((resolve) => waiting.push(resolve)); // takes over a finished call's place
  } else {
    running++;
  }
  try {
    return await task();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

function countCall() {
  const day = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10); // Singapore's day
  if (calls.day !== day) Object.assign(calls, { day, n: 0 });
  calls.n++;
}
const ttl = () => (calls.n > CALLS_SOFT_LIMIT ? ARRIVALS_SLOW_TTL_MS : ARRIVALS_TTL_MS);

// `live` false means the time comes from the timetable, not the bus's position.
// `m`: how far the bus is from the stop, in a straight line; only for live buses.
function toBus(bus, stop) {
  if (!bus?.EstimatedArrival) return null;
  const live = Number(bus.Monitored) === 1;
  const lat = Number(bus.Latitude);
  const lng = Number(bus.Longitude);
  const m = live && stop && lat && lng ? Math.round(Math.hypot((lng - stop.lng) * 111_300, (lat - stop.lat) * 110_574)) : null;
  return {
    at: bus.EstimatedArrival,
    live,
    load: bus.Load || null,
    ...(m != null && { m }),
    ...(bus.Type === "DD" && { dd: true }),
  };
}

async function fetchArrivals(code) {
  const [body, stops] = await Promise.all([
    limited(() => {
      countCall();
      return get("v3/BusArrival", { BusStopCode: code }, ARRIVALS_TIMEOUT_MS);
    }),
    allStops().catch(() => []), // only for the distance
  ]);
  if (!Array.isArray(body.Services)) throw new Error("LTA BusArrival: unexpected answer");
  const stop = stops.find((s) => s.code === code);
  return body.Services.map((s) => ({
    no: s.ServiceNo,
    to: s.NextBus?.DestinationCode || null,
    buses: [s.NextBus, s.NextBus2, s.NextBus3].map((b) => toBus(b, stop)).filter(Boolean),
  }))
    .filter((s) => s.buses.length)
    .sort((a, b) => a.no.localeCompare(b.no, "en", { numeric: true }));
}

// { at, services: [{ no, to, buses: [{ at, live, load, m?, dd? }] }] }, in
// bus number order; the outer `at` is when LTA gave the answer. When LTA fails,
// the last answer is used for up to 3 minutes: its times still count down.
async function arrivals(code) {
  let entry = arrivalsCache.get(code);
  if (entry?.services && Date.now() - entry.at < ttl()) return entry;
  if (!entry) {
    entry = { at: 0, services: null, pending: null, retryAt: 0 };
    if (arrivalsCache.size >= ARRIVALS_CACHE_MAX) arrivalsCache.delete(arrivalsCache.keys().next().value);
    arrivalsCache.set(code, entry);
  }
  // LTA just failed for this stop: don't make everyone wait for it to fail again.
  if (Date.now() < entry.retryAt) {
    if (entry.services && Date.now() - entry.at <= ARRIVALS_KEEP_MS) return entry;
    throw new Error("LTA BusArrival: failed a moment ago");
  }
  entry.pending ??= fetchArrivals(code)
    .then((services) => {
      entry.services = services;
      entry.at = Date.now();
    })
    .catch((err) => {
      entry.retryAt = Date.now() + ARRIVALS_RETRY_MS;
      throw err;
    })
    .finally(() => {
      entry.pending = null;
    });
  try {
    await entry.pending;
  } catch (err) {
    if (!entry.services || Date.now() - entry.at > ARRIVALS_KEEP_MS) throw err;
  }
  return entry;
}

// ---- Train disruptions ----
let trainsCache = { at: 0, promise: null };

// { disrupted, lines: ["NEL"], messages: ["1710hrs: NEL - ..."] }
function trains() {
  if (trainsCache.promise && Date.now() - trainsCache.at < TRAINS_TTL_MS) return trainsCache.promise;
  const promise = get("TrainServiceAlerts").then(({ value }) => {
    // Without a status we don't know, and must not say that trains are normal.
    if (!value || !Number(value.Status)) throw new Error("LTA TrainServiceAlerts: unexpected answer");
    const disrupted = Number(value.Status) === 2;
    return {
      disrupted,
      lines: disrupted ? [...new Set((value.AffectedSegments ?? []).map((s) => s.Line).filter(Boolean))] : [],
      messages: disrupted ? (value.Message ?? []).map((m) => m.Content).filter(Boolean) : [],
    };
  });
  promise.catch(() => trainsCache.promise === promise && (trainsCache = { at: 0, promise: null }));
  trainsCache = { at: Date.now(), promise };
  return promise;
}

module.exports = { configured, stopsNear, packedStops, arrivals, trains };
