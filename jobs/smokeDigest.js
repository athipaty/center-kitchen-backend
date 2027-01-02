// Smoke Finder moderator summary on the phone (ntfy, see routes/smoke/notify.js):
// - every Monday 09:00 Singapore time: the last 7 days in numbers
// - every day 09:00: a warning if the map data hasn't been refreshed for 9+ days
//   (the weekly GitHub refresh failed), at most every 3 days
// - on the 1st of every month 09:05: a reminder to look at NEA's smoking rules.
//   Only a person can: NEA's site (new since December 2026) shows no dates, and
//   its robots.txt and firewall keep programs out, as Singapore Statutes Online does.
// - every day 09:10: an alert when NTU's smoking policy shows a new "as of"
//   date for its designated smoking areas (the app's copy is in smoke-finder
//   data/operator-spots.json), once per new date; a warning when that page
//   couldn't be read for 3 days
// Counts only: no locations, no device ids.
const cron = require("node-cron");
const mongoose = require("mongoose");
const SmokeStat = require("../models/smoke/SmokeStat");
const SmokeDevice = require("../models/smoke/SmokeDevice");
const SmokeSpot = require("../models/smoke/SmokeSpot");
const SmokeReport = require("../models/smoke/SmokeReport");
const SmokeError = require("../models/smoke/SmokeError");
const { notifyModerator } = require("../routes/smoke/notify");
const { sgDay } = require("../routes/smoke/stats");

const STALE_DAYS = 9;
const STALE_REPEAT_DAYS = 3;
const REFRESH_RUNS_URL = "https://github.com/athipaty/smoke-finder/actions/workflows/refresh-data.yml";

const NEA_PAGE = "https://www.nea.gov.sg/service-and-information/smoking-prohibition/where-you-can-cant-smoke-singapore";
const WATCH_FAILS = 3; // days in a row before a warning

const metaCol = () => mongoose.connection.db.collection("smokemeta");

// Claims `id` for this period so a restart or a second instance doesn't send twice.
async function claim(id, period) {
  const res = await metaCol().updateOne({ _id: id, period: { $ne: period } }, { $set: { period, sentAt: new Date() } }, { upsert: true }).catch((err) => {
    if (err.code === 11000) return { modifiedCount: 0, upsertedCount: 0 }; // already claimed
    throw err;
  });
  return res.modifiedCount + res.upsertedCount > 0;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const daysSince = (date) => Math.floor((Date.now() - new Date(date).getTime()) / 86_400_000);

async function weeklySummary() {
  const from7 = sgDay(-7);
  const to = sgDay(-1); // the 7 full days before today
  const weekAgo = new Date(Date.now() - 7 * 86_400_000);
  const [days, actives, newDevices, visible, verified, hiddenThisWeek, openReports, meta, errorKinds, backup] = await Promise.all([
    SmokeStat.find({ _id: { $gte: from7, $lte: to } }).lean(),
    SmokeDevice.countDocuments({ days: { $elemMatch: { $gte: from7, $lte: to } } }),
    SmokeDevice.countDocuments({ first: { $gte: from7, $lte: to } }),
    SmokeSpot.countDocuments({ status: { $ne: "hidden" } }),
    SmokeSpot.countDocuments({ status: "verified" }),
    SmokeSpot.countDocuments({ status: "hidden", updatedAt: { $gte: weekAgo } }),
    SmokeReport.countDocuments({ status: "open" }),
    metaCol().findOne({ _id: "current" }, { projection: { importedAt: 1 } }),
    SmokeError.countDocuments({ lastAt: { $gte: weekAgo } }),
    metaCol().findOne({ _id: "backup" }),
  ]);
  const sum = (key) => days.reduce((n, d) => n + (key.split(".").reduce((o, k) => o?.[k], d) ?? 0), 0);
  const reports = sum("votes.gone") + sum("votes.not_allowed");

  return [
    `People: ${plural(actives, "phone")} used the app, ${newDevices} new.`,
    `Use: ${plural(sum("checks"), "check")}, ${sum("nearby")} Nearby, ${plural(sum("searches"), "search", "searches")}, ${plural(sum("checkins"), "check-in")}.`,
    `Spots: ${sum("adds")} added, ${plural(reports, "Gone/Not allowed vote")}, ${hiddenThisWeek} hidden. Now ${visible} visible (${verified} verified).`,
    `Problem reports waiting: ${openReports}.`,
    `App errors: ${errorKinds ? `${plural(errorKinds, "kind")} seen this week (Moderation > Errors).` : "none this week."}`,
    meta?.importedAt ? `Map data: imported ${daysSince(meta.importedAt)} days ago.` : "Map data: not imported yet.",
    backup?.at ? `Backup: last saved ${daysSince(backup.at)} days ago (${backup.counts?.smokespots ?? 0} spots).` : "Backup: none saved yet.",
  ].join("\n");
}

async function runWeekly() {
  if (!(await claim("digestWeekly", sgDay()))) return;
  notifyModerator("Smoke Finder: last 7 days", await weeklySummary());
}

async function runStaleCheck() {
  const meta = await metaCol().findOne({ _id: "current" }, { projection: { importedAt: 1 } });
  if (!meta?.importedAt) return;
  const age = daysSince(meta.importedAt);
  if (age < STALE_DAYS) return;
  // One warning per STALE_REPEAT_DAYS-day period.
  if (!(await claim("digestStale", `${Math.floor(Date.now() / (STALE_REPEAT_DAYS * 86_400_000))}`))) return;
  notifyModerator(
    `Smoke Finder: map data is ${age} days old`,
    `The weekly refresh hasn't imported new data since ${new Date(meta.importedAt).toISOString().slice(0, 10)}. Check the GitHub runs: ${REFRESH_RUNS_URL}`
  );
}

async function runNeaReminder() {
  if (!(await claim("digestNeaReminder", sgDay().slice(0, 7)))) return; // one a month
  notifyModerator(
    "Smoke Finder: look at NEA's smoking rules",
    `Once a month: open NEA's list and see if a place was added or taken off. If so, the app's rules (smoke-finder/src/rules.js) need the same change. ${NEA_PAGE}`
  );
}

// Runs a daily check; says so once when it failed on WATCH_FAILS days in a row,
// so a page that moved doesn't go unnoticed.
async function watched(name, check) {
  const id = `watch ${name}`;
  try {
    await check();
    await metaCol().deleteOne({ _id: id });
  } catch (err) {
    await metaCol().updateOne({ _id: id }, { $addToSet: { days: sgDay() } }, { upsert: true });
    const days = (await metaCol().findOne({ _id: id }))?.days?.length ?? 0;
    if (days >= WATCH_FAILS && (await claim(id, "told"))) notifyModerator(`Smoke Finder: can't check ${name}`, `It failed on ${days} days in a row, so a change there would be missed. Last error: ${err.message}`);
    throw err;
  }
}

// NTU's list of designated smoking areas, as last copied into the app.
const NTU_PAGE = "https://www.ntu.edu.sg/life-at-ntu/health-and-safety/policies/prohibition-of-smoking-on-ntu-campus-policy";
const NTU_LIST_AS_OF = "15 October 2025";

async function runNtuWatch() {
  const res = await fetch(NTU_PAGE, { headers: { "User-Agent": "Mozilla/5.0 (smoke-finder-sg list watcher)" }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`NTU page ${res.status}`);
  const asOf = /as of (\d{1,2} [A-Za-z]+ \d{4})/.exec(await res.text())?.[1];
  if (!asOf) throw new Error("NTU page: no 'as of' date found");
  if (asOf === NTU_LIST_AS_OF) return;
  if (!(await claim("digestNtuList", asOf))) return; // one alert per new date
  notifyModerator(
    "Smoke Finder: NTU changed its smoking areas list",
    `NTU's policy now lists designated smoking areas "as of ${asOf}" (the app has the list as of ${NTU_LIST_AS_OF}). Compare it with smoke-finder data/operator-spots.json: ${NTU_PAGE}`
  );
}

function start() {
  if (!(process.env.SMOKE_NTFY_TOPIC || process.env.NTFY_TOPIC)) {
    console.log("smokeDigest: no ntfy topic, moderator summary disabled");
    return;
  }
  const opts = { timezone: "Asia/Singapore" };
  const log = (name) => (err) => console.error(`[smokeDigest] ${name} error:`, err.message);
  cron.schedule("0 9 * * 1", () => runWeekly().catch(log("weekly")), opts);
  cron.schedule("0 9 * * *", () => runStaleCheck().catch(log("stale")), opts);
  cron.schedule("5 9 1 * *", () => runNeaReminder().catch(log("NEA reminder")), opts);
  cron.schedule("10 9 * * *", () => watched("NTU's smoking areas page", runNtuWatch).catch(log("NTU page")), opts);
  console.log("✅ smokeDigest scheduled: Mondays 09:00 SGT; stale data checked daily; NEA rules reminder on the 1st");
}

module.exports = { start, weeklySummary, runStaleCheck, runNeaReminder, watched, runNtuWatch };
