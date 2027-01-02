// Trips that end at one exact bus stop, so nobody has to cross the road: the
// last bus stops there itself. OneMap plans to a point, and often lets people
// off across the road or around the corner; those trips are put right here
// with LTA's routes, or a bus that stops there is added from a station or
// interchange before it.
const lta = require("./lta");
const onemap = require("./onemap");

const MIN = 60_000;
const WALK_M_PER_MIN = 70;
const WALK_DETOUR = 1.3; // streets are longer than a straight line
const NEAR_M = 500; // to a stop near you
const WAIT_MIN = 7; // for a bus whose next time isn't known here
const MIN_PER_STOP = 2;
const WANTED = 3;
const MAX_HUBS = 3; // OneMap calls for other ways
const MUCH_LONGER_MS = 60 * MIN;
const HUB = /\b(Stn|Int)\b/; // LTA's names for stops at a station or an interchange

const same = (a, b) => String(a).toUpperCase() === String(b).toUpperCase();
const minutesOf = (t) => {
  const m = Number(t.slice(0, 2)) * 60 + Number(t.slice(2));
  return m < 240 ? m + 1440 : m; // the service day turns at 4 am
};
// { day: 0 weekday | 1 Saturday | 2 Sunday, minute } in Singapore; holidays count as the day they fall on.
function serviceTime(ms) {
  const d = new Date(ms + 8 * 3_600_000 - 240 * MIN);
  return { day: { 0: 2, 6: 1 }[d.getUTCDay()] ?? 0, minute: d.getUTCHours() * 60 + d.getUTCMinutes() + 240 };
}
const runs = (stop, ms) => {
  const { day, minute } = serviceTime(ms);
  const [first, last] = [stop.first[day], stop.last[day]];
  return Boolean(first && last) && minute >= minutesOf(first) - WAIT_MIN && minute <= minutesOf(last);
};
// Minutes on the bus, by the timetable of the day's first bus.
function rideMinutes(stops, i, j, ms) {
  const { day } = serviceTime(ms);
  const [a, b] = [stops[i].first[day], stops[j].first[day]];
  const m = a && b ? minutesOf(b) - minutesOf(a) : 0;
  return m > 0 ? m : (j - i) * MIN_PER_STOP;
}

const rides = (trip) => trip.legs.filter((l) => l.mode !== "walk");
// The same buses from a stop further on are not another way.
const wayOf = (trip) => rides(trip).map((l) => l.no).join(">");
const build = (legs, extra) => ({ start: legs[0].start, end: legs[legs.length - 1].end, walkM: legs.reduce((a, l) => a + (l.mode === "walk" ? l.m : 0), 0), fare: null, legs, ...extra });
const withoutLastWalk = (trip) => (trip.legs[trip.legs.length - 1].mode === "walk" ? build(trip.legs.slice(0, -1), { fare: trip.fare }) : trip);

async function tripsToStop(from, code, busOnly) {
  const [services, stops] = await Promise.all([lta.servicesTo(code), lta.allStops()]);
  const byCode = new Map(stops.map((s) => [s.code, s]));
  const target = byCode.get(code);
  if (!target) return null;
  const place = (c) => (({ name, lat, lng }) => ({ name, code: c, lat, lng }))(byCode.get(c));

  const plans = await Promise.allSettled((busOnly ? [true] : [false, true]).map((only) => onemap.planTrips(from, target, only)));
  if (plans.every((p) => p.status === "rejected")) throw plans[0].reason;
  const planned = plans.flatMap((p) => p.value ?? []).filter((t) => rides(t).length);

  const ways = new Map();
  const add = (trip) => {
    const had = trip && ways.get(wayOf(trip));
    if (trip && (!had || (had.approx && !trip.approx) || (Boolean(had.approx) === Boolean(trip.approx) && trip.end < had.end))) ways.set(wayOf(trip), trip);
  };
  // The bus from stop i of a service to the chosen stop.
  const busLeg = ({ no, stops: list, at }, i, start) => ({ mode: "bus", no, from: place(list[i].code), to: place(code), stops: at - i, start, end: start + rideMinutes(list, i, at, start) * MIN, m: 0, path: null });
  // A trip on a bus that also stops at the chosen stop: stay on, or get off earlier.
  const putRight = (trip) => {
    for (let k = trip.legs.length - 1; k >= 0; k--) {
      const leg = trip.legs[k];
      if (leg.mode !== "bus") continue;
      for (const s of services) {
        if (!same(s.no, leg.no)) continue;
        const i = s.stops.slice(0, s.at).map((x) => x.code).lastIndexOf(leg.from.code);
        if (i >= 0) return build([...trip.legs.slice(0, k), { ...busLeg(s, i, leg.start), no: leg.no }], { approx: true });
      }
    }
    return null;
  };
  for (const trip of planned) {
    const all = rides(trip);
    const last = all[all.length - 1];
    add(last.mode === "bus" && last.to.code === code ? withoutLastWalk(trip) : putRight(trip));
  }

  // Buses straight from a stop near you.
  const now = Date.now();
  const near = new Map((await lta.stopsNear(from.lat, from.lng, NEAR_M)).map((s) => [s.code, s.distanceM * WALK_DETOUR]));
  const origin = { name: "", code: null, lat: from.lat, lng: from.lng };
  const direct = new Set();
  for (const s of services) {
    let best = null;
    s.stops.slice(0, s.at).forEach((x, i) => {
      if (!near.has(x.code) || !byCode.has(x.code) || !runs(x, now)) return;
      const walk = Math.ceil(near.get(x.code) / WALK_M_PER_MIN);
      const leg = busLeg(s, i, now + (walk + WAIT_MIN) * MIN);
      if (!best || leg.end < best.leg.end) best = { leg, walk, m: Math.round(near.get(x.code)) };
    });
    if (!best) continue;
    direct.add(s.no);
    add(build([{ mode: "walk", no: null, from: origin, to: best.leg.from, stops: 1, start: now, end: now + best.walk * MIN, m: best.m, path: null }, best.leg], { approx: true }));
  }

  // Too few: to a station or interchange before the stop, and on with a bus that stops there.
  if (ways.size < WANTED) {
    const hubs = new Map();
    for (const s of services) {
      if (direct.has(s.no)) continue;
      const usable = (i) => byCode.has(s.stops[i].code) && !near.has(s.stops[i].code) && runs(s.stops[i], now);
      let i = s.at - 1;
      while (i >= 0 && !(HUB.test(byCode.get(s.stops[i].code)?.name) && usable(i))) i--;
      if (i < 0 && usable(0)) i = 0; // where it starts
      if (i < 0) continue;
      const minutes = rideMinutes(s.stops, i, s.at, now);
      const hub = s.stops[i].code;
      if (!hubs.has(hub) || minutes < hubs.get(hub).minutes) hubs.set(hub, { s, i, minutes });
    }
    const nearest = [...hubs].sort(([, a], [, b]) => a.minutes - b.minutes).slice(0, MAX_HUBS);
    await Promise.all(
      nearest.map(async ([hub, { s, i }]) => {
        const there = await onemap.planTrips(from, byCode.get(hub), busOnly, true).catch(() => []);
        for (const trip of there.slice(0, 2)) {
          const right = putRight(trip);
          if (right) {
            add(right);
            continue;
          }
          const all = rides(trip);
          const to = all.length && all[all.length - 1].to.code === hub ? withoutLastWalk(trip) : trip;
          const start = to.end + WAIT_MIN * MIN;
          if (runs(s.stops[i], start)) add(build([...to.legs, busLeg(s, i, start)], { approx: true }));
        }
      })
    );
  }

  const list = [...ways.values()].sort((a, b) => a.end - b.end);
  return list.filter((t) => t.end <= list[0].end + MUCH_LONGER_MS).slice(0, 5);
}

module.exports = { tripsToStop };
