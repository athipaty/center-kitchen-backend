// LTA DataMall: bus stops, live bus arrivals and train disruptions for Smoke Finder.
// Needs LTA_ACCOUNT_KEY (free: https://datamall.lta.gov.sg, "Request for API Access").
const zlib = require("zlib");
const { createHash } = require("crypto");
const mongoose = require("mongoose");

const API = "https://datamall2.mytransport.sg/ltaodataservice";
const PAGE = 500; // DataMall returns lists 500 at a time
const PAGES_AT_ONCE = 4;
const MAX_PAGES = 120; // about 5,200 stops and 26,000 route rows today; a stop for a runaway loop
const LIST_TTL_MS = 24 * 3_600_000;
const LIST_RETRY_MS = 60_000; // wait this long after a failed refresh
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

async function getAll(path) {
  const rows = [];
  for (let page = 0; page < MAX_PAGES; page += PAGES_AT_ONCE) {
    const bodies = await Promise.all(Array.from({ length: PAGES_AT_ONCE }, (_, i) => get(path, { $skip: String((page + i) * PAGE) })));
    for (const { value } of bodies) {
      if (!Array.isArray(value)) throw new Error(`LTA ${path}: unexpected answer`);
      rows.push(...value);
    }
    if (bodies.some((b) => b.value.length < PAGE)) break;
  }
  if (!rows.length) throw new Error(`LTA ${path}: empty list`);
  return rows;
}

// A list kept in memory and in MongoDB and refreshed daily, so it's there
// straight after a restart and when LTA is down. `pack` and `unpack` turn it
// into what is stored and back.
function dailyList({ id, name, load, pack, unpack, ttlMs = LIST_TTL_MS }) {
  const stored = () => mongoose.connection.db.collection("smokebusstops");
  let cache = { until: 0, list: null };
  let refreshing = null;
  let starting = null;

  const refresh = () =>
    (refreshing ??= load()
      .then(async (list) => {
        cache = { until: Date.now() + ttlMs, list };
        await Promise.resolve()
          .then(() => stored().replaceOne({ _id: id }, { at: Date.now(), ...pack(list) }, { upsert: true }))
          .catch((err) => console.error(`smoke: couldn't store the ${name}:`, err.message));
        return list;
      })
      .catch((err) => {
        cache.until = Date.now() + LIST_RETRY_MS;
        throw err;
      })
      .finally(() => {
        refreshing = null;
      }));

  async function first() {
    const doc = await stored()
      .findOne({ _id: id })
      .then((d) => d && { at: d.at, list: unpack(d) })
      .catch(() => null);
    if (doc?.list) {
      cache = { until: doc.at + ttlMs, list: doc.list };
      return doc.list;
    }
    if (Date.now() < cache.until) throw new Error(`LTA ${name}: failed a moment ago`);
    return refresh();
  }

  async function all() {
    if (!cache.list) {
      return (starting ??= first().finally(() => {
        starting = null;
      }));
    }
    // Old list: answer from it now, and fetch the new one in the background.
    if (Date.now() >= cache.until) refresh().catch((err) => console.error(`smoke: keeping the old ${name}:`, err.message));
    return cache.list;
  }
  // What is there now, without waiting; null starts loading it.
  const now = () => {
    all().catch(() => {});
    return cache.list;
  };
  return { all, now };
}

// ---- Bus stops ----
// Smoking checks use the list too: an answer must not change just because the
// list couldn't be loaded.
const { all: allStops } = dailyList({
  id: "current",
  name: "bus stop list",
  load: async () => {
    const list = (await getAll("BusStops"))
      .map((s) => ({ code: s.BusStopCode, name: s.Description, road: s.RoadName, lat: Number(s.Latitude), lng: Number(s.Longitude) }))
      .filter((s) => s.lat && s.lng);
    if (!list.length) throw new Error("LTA BusStops: empty list");
    return list;
  },
  pack: (list) => ({ list }),
  unpack: (doc) => (doc.list?.length ? doc.list : null),
});

// ---- Routes, with first and last buses ----
// Times are "HHMM" for [weekdays, Saturday, Sunday and public holidays], or null.
const DAY_KEYS = ["WD", "SAT", "SUN"];
const hhmm = (v) => (/^([01]\d|2[0-4])[0-5]\d$/.test(v) ? v : null);
// Minutes into the service day: a bus at 00:15 belongs to the evening before.
const serviceMinutes = (t) => {
  const m = Number(t.slice(0, 2)) * 60 + Number(t.slice(2));
  return m < 240 ? m + 1440 : m;
};
const earliest = (a, b) => (!a || !b ? a ?? b : serviceMinutes(a) <= serviceMinutes(b) ? a : b);

// rows: [[no, direction, sequence, stop code, first, last]]
function indexRoutes(rows) {
  const byNo = new Map(); // bus number -> [[{ code, first, last }]], one list per direction
  const grouped = new Map();
  for (const [no, dir, seq, code, first, last] of rows) {
    const key = `${no}/${dir}`;
    if (!grouped.has(key)) grouped.set(key, { no, dir, stops: [] });
    grouped.get(key).stops.push({ seq, code, first, last });
  }
  const byStop = new Map(); // stop code -> Map(bus number -> { no, to, first, last })
  for (const { no, stops } of [...grouped.values()].sort((a, b) => a.dir - b.dir)) {
    stops.sort((a, b) => a.seq - b.seq);
    if (!byNo.has(no)) byNo.set(no, []);
    byNo.get(no).push(stops.map(({ code, first, last }) => ({ code, first, last })));
    const to = stops[stops.length - 1].code;
    // Not the last stop: nobody gets on there, and on a loop its times are those of arriving.
    for (const s of stops.slice(0, -1)) {
      if (!byStop.has(s.code)) byStop.set(s.code, new Map());
      const here = byStop.get(s.code);
      const had = here.get(no);
      // A number that passes twice: the earlier last bus is the safe one to show.
      here.set(no, had ? { ...had, first: had.first.map((t, i) => earliest(t, s.first[i])), last: had.last.map((t, i) => earliest(t, s.last[i])) } : { no, to, first: s.first, last: s.last });
    }
  }
  return { rows, byNo, byStop };
}

const routes = dailyList({
  id: "routes",
  name: "bus routes",
  load: async () =>
    indexRoutes(
      (await getAll("BusRoutes")).map((r) => [r.ServiceNo, Number(r.Direction), Number(r.StopSequence), r.BusStopCode, DAY_KEYS.map((d) => hhmm(r[`${d}_FirstBus`])), DAY_KEYS.map((d) => hhmm(r[`${d}_LastBus`]))])
    ),
  pack: ({ rows }) => ({ gzip: zlib.gzipSync(JSON.stringify(rows)) }),
  // MongoDB gives a Binary, with the bytes in .buffer; a Buffer's own .buffer is a shared pool.
  unpack: (doc) => (doc.gzip ? indexRoutes(JSON.parse(zlib.gunzipSync(Buffer.isBuffer(doc.gzip) ? doc.gzip : doc.gzip.buffer))) : null),
});

// Every stop of a bus number: [[{ code, name, first, last }]] per direction, or null.
async function route(no) {
  const [{ byNo }, stops] = await Promise.all([routes.all(), allStops()]);
  const directions = byNo.get(no);
  if (!directions) return null;
  const names = new Map(stops.map((s) => [s.code, s.name]));
  return directions.map((list) => list.map((s) => ({ ...s, name: names.get(s.code) ?? s.code })));
}

const routeList = async () => Object.fromEntries([...(await routes.all()).byNo].map(([no, directions]) => [no, directions.map((d) => d.map((s) => s.code))]));

// Directions of buses that pass one of `from` and later one of `to`, without
// changing: [{ no, end, on: [[code, position]], off: [[code, position]] }].
// From memory, so it costs LTA nothing.
async function direct(from, to) {
  const { byNo } = await routes.all();
  const [starts, goals] = [new Set(from), new Set(to)];
  const found = [];
  for (const [no, directions] of byNo) {
    for (const stops of directions) {
      const at = (codes) => stops.flatMap((s, i) => (codes.has(s.code) ? [[s.code, i]] : []));
      const off = at(goals);
      if (!off.length) continue;
      const on = at(starts).filter(([, i]) => off.some(([, j]) => j > i));
      if (on.length) found.push({ no, end: stops[stops.length - 1].code, on, off });
    }
  }
  return found;
}

// Every bus that stops at a stop, where you can get off: [{ no, stops: [{ code, first, last }], at }],
// `at`: its place in the list.
async function servicesTo(code) {
  const found = [];
  for (const [no, directions] of (await routes.all()).byNo) {
    for (const stops of directions) {
      const at = stops.map((s) => s.code).lastIndexOf(code);
      if (at > 0) found.push({ no, stops, at });
    }
  }
  return found;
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
    ...(typeof bus.Feature === "string" && { wab: bus.Feature === "WAB" }), // takes wheelchairs
    ...(m != null && { m }),
    ...(["SD", "DD", "BD"].includes(bus.Type) && { type: bus.Type }), // single deck, double deck, bendy
    ...(bus.Type === "DD" && { dd: true }), // for apps from before `type`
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
  const here = routes.now()?.byStop.get(code);
  const times = (no) => {
    const s = here?.get(no);
    return s && { first: s.first, last: s.last };
  };
  const coming = body.Services.map((s) => ({
    no: s.ServiceNo,
    to: s.NextBus?.DestinationCode || null,
    buses: [s.NextBus, s.NextBus2, s.NextBus3].map((b) => toBus(b, stop)).filter(Boolean),
    ...times(s.ServiceNo),
  })).filter((s) => s.buses.length);
  const listed = new Set(coming.map((s) => s.no));
  const idle = [...(here?.values() ?? [])].filter((s) => !listed.has(s.no)).map((s) => ({ no: s.no, to: s.to, buses: [], first: s.first, last: s.last }));
  return [...coming, ...idle].sort((a, b) => a.no.localeCompare(b.no, "en", { numeric: true }));
}

// Every number that stops here, also those with nothing coming (no `buses`).
// { at, services: [{ no, to, first?, last?, buses: [{ at, live, load, m?, type?, dd? }] }] }, in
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

module.exports = { get, dailyList, configured, allStops, stopsNear, packedStops, route, routeList, direct, servicesTo, arrivals, trains };
