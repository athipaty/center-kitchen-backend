// MRT and LRT for the app: LTA's train timetable packed small enough for a
// phone to keep, and one shared answer about crowds and lifts under repair.
// Next trains and trips are then worked out on the phone, not here.
const zlib = require("zlib");
const readline = require("readline");
const { Readable } = require("stream");
const { createHash } = require("crypto");
const lta = require("./lta");

const NETWORK_TTL_MS = 2 * 24 * 60 * 60_000;
const CROWD_TTL_MS = 5 * 60_000; // LTA renews it every 10 minutes
const CROWD_KEEP_MS = 20 * 60_000; // older than this says nothing about now
const LIFTS_TTL_MS = 30 * 60_000;
const RETRY_MS = 60_000;
const MAX_ZIP_BYTES = 30_000_000;
const CROWD_LINES = ["NSL", "EWL", "CGL", "NEL", "CCL", "CEL", "DTL", "TEL", "BPL", "SLRT", "PLRT"];

// ---- The feed (GTFS: a ZIP of CSV files) ----
function zipEntries(buf) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error("LTA train timetable: not a ZIP");
  const entries = {};
  let at = buf.readUInt32LE(end + 16);
  for (let n = buf.readUInt16LE(end + 10); n > 0; n--) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error("LTA train timetable: broken ZIP");
    const nameLength = buf.readUInt16LE(at + 28);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLength).split("/").pop();
    const local = buf.readUInt32LE(at + 42);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (name) entries[name] = { deflated: buf.readUInt16LE(at + 10) !== 0, data: buf.subarray(start, start + buf.readUInt32LE(at + 20)) };
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return entries;
}

function cells(line) {
  if (!line.includes('"')) return line.split(",");
  const out = [];
  for (const m of line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)) out.push(m[1] !== undefined ? m[1].replace(/""/g, '"') : m[2]);
  return out;
}

// Row by row, so the big file (every train at every station) is never in memory
// whole and other requests get their turn in between.
async function* rows(entries, name) {
  const entry = entries[name];
  if (!entry) throw new Error(`LTA train timetable: no ${name}`);
  const raw = Readable.from((function* () {
    for (let i = 0; i < entry.data.length; i += 16_384) yield entry.data.subarray(i, i + 16_384);
  })());
  const input = entry.deflated ? raw.pipe(zlib.createInflateRaw()) : raw;
  let columns = null;
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (!line) continue;
    const values = cells(line);
    if (!columns) columns = values.map((c) => c.replace(/^\uFEFF/, "").trim());
    else yield Object.fromEntries(columns.map((c, i) => [c, (values[i] ?? "").trim()]));
  }
}
const all = async (entries, name) => {
  const list = [];
  for await (const row of rows(entries, name)) list.push(row);
  return list;
};

const seconds = (t) => {
  const [h, m, s] = t.split(":").map(Number);
  return h * 3600 + m * 60 + (s || 0);
};
const CODE = /^(?:[A-Z]{2}\d{1,2}[A-Z]?|STC|PTC)/;
const SPELLED = { "One-North": "one-north", Harbourfront: "HarbourFront", Macpherson: "MacPherson" };
const tidyName = (name) => {
  const s = name.replace(/\s*\(?\b(?:(?:MRT|LRT)(?:\s*\/\s*(?:MRT|LRT))?\s*)?(?:station|stn)\b\)?.*$/i, "").replace(/\s*\((?:[A-Z]{2}\d+[\s/,-]*)+\)\s*$/, "").trim() || name;
  if (s !== s.toUpperCase()) return s;
  const title = s.toLowerCase().replace(/(^|[\s\-('/])([a-z])/g, (_, a, b) => a + b.toUpperCase());
  return SPELLED[title] ?? title;
};

// -> { stations: [[codes, name, lat, lng]], services: [[days from Sunday, start, end, { date: 1|2 }]],
//      patterns: [[line, headsign, [station], [profile], [[service, [start differences], [profile, count, ...]]]]] }
// A pattern is one way of running a line. A profile: seconds of [run, dwell] for
// every stop. A trip is then just its start and which profile it follows.
async function buildNetwork(zip) {
  const entries = zipEntries(zip);
  const stations = new Map(); // name -> station
  const stationOf = new Map(); // stop id -> station
  for (const s of await all(entries, "stops.txt")) {
    const code = [s.stop_code, s.parent_station, s.stop_id].map((c) => CODE.exec(c ?? "")?.[0]).find(Boolean);
    const lat = Number(s.stop_lat);
    const lng = Number(s.stop_lon);
    if (!code || !lat || !lng || s.location_type === "2") continue; // 2: an exit
    const name = tidyName(s.stop_name);
    const key = name.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!stations.has(key)) stations.set(key, { i: stations.size, name, codes: new Set(), lat, lng });
    stations.get(key).codes.add(code);
    stationOf.set(s.stop_id, stations.get(key));
  }

  const services = new Map();
  const service = (id) => {
    if (!services.has(id)) services.set(id, { i: services.size, row: ["0000000", "19700101", "19700101", {}] });
    return services.get(id);
  };
  const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  for (const c of await all(entries, "calendar.txt")) Object.assign(service(c.service_id).row, [DAYS.map((d) => (c[d] === "1" ? 1 : 0)).join(""), c.start_date, c.end_date]);
  if (entries["calendar_dates.txt"]) for (const d of await all(entries, "calendar_dates.txt")) service(d.service_id).row[3][d.date] = Number(d.exception_type);

  const lines = new Map((await all(entries, "routes.txt")).map((r) => [r.route_id, r.route_short_name || r.route_id]));
  const trips = new Map();
  for (const t of await all(entries, "trips.txt")) trips.set(t.trip_id, { line: lines.get(t.route_id) ?? t.route_id, head: t.trip_headsign ?? "", service: service(t.service_id).i, stops: [] });
  let n = 0;
  for await (const r of rows(entries, "stop_times.txt")) {
    const station = stationOf.get(r.stop_id);
    const trip = trips.get(r.trip_id);
    if (!station || !trip) continue;
    const arrive = seconds(r.arrival_time || r.departure_time);
    trip.stops.push([Number(r.stop_sequence), station.i, arrive, seconds(r.departure_time || r.arrival_time)]);
    if (++n % 5000 === 0) await new Promise(setImmediate);
  }

  const patterns = new Map();
  for (const { line, head, service: sv, stops } of trips.values()) {
    if (stops.length < 2) continue;
    stops.sort((a, b) => a[0] - b[0]);
    const key = `${line}|${stops.map((s) => s[1]).join(",")}`;
    if (!patterns.has(key)) patterns.set(key, { line, heads: new Map(), stops: stops.map((s) => s[1]), profiles: new Map(), byService: new Map() });
    const p = patterns.get(key);
    p.heads.set(head, (p.heads.get(head) ?? 0) + 1);
    const profile = JSON.stringify(stops.flatMap((s, i) => [i ? s[2] - stops[i - 1][3] : 0, s[3] - s[2]]));
    if (!p.profiles.has(profile)) p.profiles.set(profile, p.profiles.size);
    if (!p.byService.has(sv)) p.byService.set(sv, []);
    p.byService.get(sv).push([stops[0][2], p.profiles.get(profile)]);
  }
  if (stations.size < 100 || patterns.size < 20) throw new Error(`LTA train timetable: only ${stations.size} stations and ${patterns.size} patterns`);

  return {
    stations: [...stations.values()].map((s) => [[...s.codes].join("/"), s.name, Number(s.lat.toFixed(5)), Number(s.lng.toFixed(5))]),
    services: [...services.values()].map((s) => s.row),
    patterns: [...patterns.values()].map((p) => [
      p.line,
      [...p.heads].sort((a, b) => b[1] - a[1])[0][0],
      p.stops,
      [...p.profiles.keys()].map((x) => JSON.parse(x)),
      [...p.byService].map(([sv, list]) => {
        list.sort((a, b) => a[0] - b[0]);
        const runs = [];
        for (const [, profile] of list) {
          if (runs.length && runs[runs.length - 2] === profile) runs[runs.length - 1]++;
          else runs.push(profile, 1);
        }
        return [sv, list.map(([start], i) => (i ? start - list[i - 1][0] : start)), runs];
      }),
    ]),
  };
}

async function download() {
  const { value } = await lta.get("GTFSScheduleTrain");
  const link = (Array.isArray(value) ? value[0] : value)?.link ?? (Array.isArray(value) ? value[0] : value)?.Link;
  if (!link) throw new Error("LTA GTFSScheduleTrain: no link");
  const res = await fetch(link, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`LTA train timetable: download failed (${res.status})`);
  const zip = Buffer.from(await res.arrayBuffer());
  if (zip.length > MAX_ZIP_BYTES) throw new Error("LTA train timetable: too big");
  return zip;
}

// Kept only as it is sent: zipped, with its etag.
const network = lta.dailyList({
  id: "rail",
  name: "train timetable",
  ttlMs: NETWORK_TTL_MS,
  load: async () => {
    const json = JSON.stringify(await buildNetwork(await download()));
    return { gzip: zlib.gzipSync(json, { level: 9 }), etag: `"${createHash("sha1").update(json).digest("hex")}"` };
  },
  pack: (packed) => packed,
  unpack: (doc) => (doc.gzip && doc.etag ? { gzip: Buffer.isBuffer(doc.gzip) ? doc.gzip : Buffer.from(doc.gzip.buffer), etag: doc.etag } : null),
});

// ---- Now: crowds and lifts ----
// One answer for everyone, renewed at most every `ttlMs`; a failure keeps the last one for `keepMs`.
function shared(load, ttlMs, keepMs) {
  let last = null; // { at, value }
  let retryAt = 0;
  let pending = null;
  return async () => {
    const now = Date.now();
    if ((!last || now - last.at > ttlMs) && now >= retryAt && !pending) {
      pending = load()
        .then((value) => (last = { at: Date.now(), value }))
        .catch((err) => {
          retryAt = Date.now() + RETRY_MS;
          console.error("smoke: rail status failed:", err.message);
        })
        .finally(() => (pending = null));
    }
    if (pending && (!last || now - last.at > keepMs)) await pending;
    return last && Date.now() - last.at <= keepMs ? last.value : null;
  };
}

// { EW13: "l" | "m" | "h" }; stations LTA says nothing about are left out.
const crowds = shared(
  async () => {
    const answers = await Promise.allSettled(CROWD_LINES.map((TrainLine) => lta.get("PCDRealTime", { TrainLine })));
    const found = {};
    for (const a of answers) {
      if (a.status !== "fulfilled" || !Array.isArray(a.value.value)) continue;
      for (const { Station, CrowdLevel } of a.value.value) if (/^[lmh]$/i.test(CrowdLevel ?? "")) found[Station] = CrowdLevel.toLowerCase();
    }
    if (answers.every((a) => a.status === "rejected")) throw answers[0].reason;
    return found;
  },
  CROWD_TTL_MS,
  CROWD_KEEP_MS
);
// [[station code, which lift]]
const lifts = shared(
  async () => {
    const { value } = await lta.get("v2/FacilitiesMaintenance");
    if (!Array.isArray(value)) throw new Error("LTA FacilitiesMaintenance: unexpected answer");
    return value.filter((v) => v.StationCode).map((v) => [v.StationCode, v.LiftDesc || v.LiftID || ""]);
  },
  LIFTS_TTL_MS,
  6 * 60 * 60_000
);

// null for what isn't known right now, so the app never says "not crowded" by mistake.
async function status() {
  const [trains, crowd, lift] = await Promise.all([lta.trains().catch(() => null), crowds(), lifts()]);
  return { trains, crowd, lifts: lift };
}

module.exports = { network: network.all, status, buildNetwork };
