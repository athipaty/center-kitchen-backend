// LTA DataMall: bus stops, live bus arrivals and train disruptions for Smoke Finder.
// Needs LTA_ACCOUNT_KEY (free: https://datamall.lta.gov.sg, "Request for API Access").
const mongoose = require("mongoose");

const API = "https://datamall2.mytransport.sg/ltaodataservice";
const PAGE = 500; // DataMall returns lists 500 at a time
const PAGES_AT_ONCE = 4;
const MAX_PAGES = 40; // about 5,200 stops today; a stop for a runaway loop
const STOPS_TTL_MS = 24 * 3_600_000;
const STOPS_RETRY_MS = 60_000; // wait this long after a failed refresh
const ARRIVALS_TTL_MS = 15_000; // LTA refreshes about every 20 seconds
const ARRIVALS_CACHE_MAX = 1000;
const TRAINS_TTL_MS = 60_000;

const configured = () => Boolean(process.env.LTA_ACCOUNT_KEY);

async function get(path, params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API}/${path}${query ? `?${query}` : ""}`, {
    headers: { AccountKey: process.env.LTA_ACCOUNT_KEY, accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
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
const arrivalsCache = new Map(); // stop code -> { at, promise }

// `live` false means the time comes from the timetable, not the bus's position.
function toBus(bus) {
  if (!bus?.EstimatedArrival) return null;
  return { at: bus.EstimatedArrival, live: Number(bus.Monitored) === 1, load: bus.Load || null };
}

// [{ no, buses: [{ at, live, load }] }], in bus number order.
function arrivals(code) {
  const hit = arrivalsCache.get(code);
  if (hit && Date.now() - hit.at < ARRIVALS_TTL_MS) return hit.promise;
  const promise = get("v3/BusArrival", { BusStopCode: code }).then((body) => {
    if (!Array.isArray(body.Services)) throw new Error("LTA BusArrival: unexpected answer");
    return body.Services.map((s) => ({ no: s.ServiceNo, buses: [s.NextBus, s.NextBus2, s.NextBus3].map(toBus).filter(Boolean) }))
      .filter((s) => s.buses.length)
      .sort((a, b) => a.no.localeCompare(b.no, "en", { numeric: true }));
  });
  promise.catch(() => arrivalsCache.get(code)?.promise === promise && arrivalsCache.delete(code)); // don't keep a failure
  arrivalsCache.delete(code); // re-adding moves it to the end, so the oldest is first
  if (arrivalsCache.size >= ARRIVALS_CACHE_MAX) arrivalsCache.delete(arrivalsCache.keys().next().value);
  arrivalsCache.set(code, { at: Date.now(), promise });
  return promise;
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

module.exports = { configured, stopsNear, arrivals, trains };
