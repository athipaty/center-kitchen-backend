// "Tell me when my bus is 3 minutes away." The server watches the bus, so the
// phone can be locked. Watched stops use the same shared answers as the Buses
// screen, and are asked for less often while the bus is far off.
const express = require("express");
const rateLimit = require("express-rate-limit");
const SmokeBusAlert = require("../../models/smoke/SmokeBusAlert");
const { deviceHash } = require("./lib");
const lta = require("./lta");
const { LANGS, pushConfigured, sendPush, validSubscription } = require("./push");

const router = express.Router();
const MINUTES = [3, 5, 10];
const MAX_PER_DEVICE = 5;
const MAX_WATCHED = 20_000;
const LIFE_MS = 2 * 3_600_000;
const LOOP_MS = 10_000;
const CHECK_MIN_MS = 20_000;
const CHECK_MAX_MS = 90_000;
const SAME_BUS_MS = 15 * 60_000; // an expected time further off than this is another bus
const LOST_AFTER = 4; // checks in a row without that bus

const TEXTS = {
  en: { soon: "Bus {no} in {n} min", now: "Bus {no} is arriving", lost: "Bus {no}: no live time any more", check: "Open the app to see the next bus." },
  zh: { soon: "{no} 路公交还有 {n} 分钟到站", now: "{no} 路公交即将到站", lost: "{no} 路公交：已没有实时到站时间", check: "请打开应用查看下一班车。" },
  ms: { soon: "Bas {no} dalam {n} min", now: "Bas {no} hampir tiba", lost: "Bas {no}: tiada lagi masa langsung", check: "Buka aplikasi untuk melihat bas seterusnya." },
  ta: { soon: "பேருந்து {no} இன்னும் {n} நிமிடத்தில்", now: "பேருந்து {no} வந்துகொண்டிருக்கிறது", lost: "பேருந்து {no}: நேரடி நேரம் இப்போது இல்லை", check: "அடுத்த பேருந்தைப் பார்க்கச் செயலியைத் திறக்கவும்." },
  th: { soon: "รถเมล์สาย {no} อีก {n} นาที", now: "รถเมล์สาย {no} กำลังจะถึง", lost: "สาย {no}: ไม่มีเวลาจริงแล้ว", check: "เปิดแอปเพื่อดูรถคันถัดไป" },
};
const fill = (text, vars) => text.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");

const watched = new Map(); // alert id -> { alert, missed }
const dueAt = new Map(); // stop code -> when to look again

const watch = (alert) => {
  watched.set(String(alert._id), { alert, missed: 0 });
  dueAt.delete(alert.stop); // look at the next round
};

const timesOf = (services, no) => services.filter((s) => s.no === no).flatMap((s) => s.buses.map((b) => new Date(b.at).getTime()));

// Deleting first makes sure it's sent once, also while two servers overlap in a deploy.
async function finish({ alert }, title, body, send) {
  watched.delete(String(alert._id));
  const mine = await SmokeBusAlert.findOneAndDelete({ _id: alert._id });
  if (!mine) return;
  const url = `/bus?no=${encodeURIComponent(alert.no)}&stop=${alert.stop}`;
  const result = await send(alert.subscription, { title, body, url, tag: `bus-${alert.stop}-${alert.no}` }, { TTL: 300, urgency: "high" });
  if (!result.ok && !result.gone) console.error("smoke: bus alert not delivered:", result.error);
}

async function checkStop(stop, entries, send) {
  let services;
  try {
    ({ services } = await lta.arrivals(stop));
  } catch {
    services = null; // LTA is down: judged by the last expected time until it's back
  }
  const now = Date.now();
  let next = CHECK_MAX_MS;
  await Promise.all(
    entries.map(async (entry) => {
      const { alert } = entry;
      if (services) {
        const target = alert.target.getTime();
        const same = timesOf(services, alert.no)
          .filter((at) => Math.abs(at - target) < SAME_BUS_MS)
          .sort((a, b) => Math.abs(a - target) - Math.abs(b - target))[0];
        entry.missed = same ? 0 : entry.missed + 1;
        if (same) alert.target = new Date(same);
      }
      const texts = TEXTS[alert.lang] ?? TEXTS.en;
      const left = alert.target.getTime() - now;
      if (entry.missed >= LOST_AFTER) return finish(entry, fill(texts.lost, alert), `${alert.stopName}. ${texts.check}`, send);
      if (left <= alert.minutes * 60_000 + LOOP_MS) {
        const n = Math.floor((left + 15_000) / 60_000);
        return finish(entry, fill(n < 1 ? texts.now : texts.soon, { no: alert.no, n }), alert.stopName, send);
      }
      next = Math.min(next, (left - alert.minutes * 60_000) / 3);
    })
  );
  dueAt.set(stop, Date.now() + Math.max(CHECK_MIN_MS, next));
}

let running = false;
async function runOnce({ send = sendPush } = {}) {
  if (running) return;
  running = true;
  try {
    const now = Date.now();
    const stops = new Map();
    for (const [id, entry] of watched) {
      if (entry.alert.expires.getTime() < now) watched.delete(id);
      else if ((dueAt.get(entry.alert.stop) ?? 0) <= now) stops.set(entry.alert.stop, [...(stops.get(entry.alert.stop) ?? []), entry]);
    }
    if (!watched.size) dueAt.clear();
    await Promise.all([...stops].map(([stop, entries]) => checkStop(stop, entries, send).catch((err) => console.error("smoke: bus alert failed:", err.message))));
  } finally {
    running = false;
  }
}

// Picks up what was being watched before a restart.
async function start() {
  if (!pushConfigured() || !lta.configured()) return;
  setInterval(() => runOnce().catch((err) => console.error("smoke: bus alerts failed:", err.message)), LOOP_MS);
  try {
    for (const alert of await SmokeBusAlert.find({ expires: { $gt: new Date() } }).lean()) if (!watched.has(String(alert._id))) watch(alert);
  } catch (err) {
    console.error("smoke: couldn't load the bus alerts:", err.message);
  }
}

const limiter = rateLimit({ windowMs: 10 * 60_000, max: 300, standardHeaders: true, legacyHeaders: false, message: { error: "Too many changes. Try again later." } });
const brief = (a) => ({ stop: a.stop, stopName: a.stopName, no: a.no, minutes: a.minutes, target: a.target });

router.use((req, res, next) => {
  req.device = deviceHash(req);
  if (!req.device) return res.status(400).json({ error: "Missing device id" });
  next();
});

// This phone's alerts: { alerts: [{ stop, stopName, no, minutes, target }] }
router.get("/", async (req, res) => {
  try {
    const list = await SmokeBusAlert.find({ device: req.device, expires: { $gt: new Date() } }).lean();
    res.json({ alerts: list.map(brief) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// {"stop":"09023","stopName":"…","no":"143","minutes":3,"lang":"en","subscription":{…}}
router.post("/", limiter, async (req, res) => {
  try {
    if (!pushConfigured()) return res.status(503).json({ error: "Alerts are not set up yet", code: "not_configured" });
    const { stop, stopName, no, minutes, lang, subscription } = req.body ?? {};
    if (typeof stop !== "string" || !/^\d{5}$/.test(stop) || typeof no !== "string" || !/^[0-9A-Z]{1,6}$/i.test(no) || !MINUTES.includes(minutes)) {
      return res.status(400).json({ error: "Invalid bus alert" });
    }
    if (!validSubscription(subscription)) return res.status(400).json({ error: "Invalid push subscription" });
    if (watched.size >= MAX_WATCHED) return res.status(503).json({ error: "Too many alerts right now. Try again later." });
    if ((await SmokeBusAlert.countDocuments({ device: req.device, $nor: [{ stop, no }], expires: { $gt: new Date() } })) >= MAX_PER_DEVICE) {
      return res.status(409).json({ error: `You can have ${MAX_PER_DEVICE} bus alerts at a time`, code: "too_many" });
    }

    // The first bus that isn't already closer than that.
    const { services } = await lta.arrivals(stop);
    const target = timesOf(services, no)
      .sort((a, b) => a - b)
      .find((at) => at - Date.now() > (minutes + 0.5) * 60_000);
    if (!target) return res.status(409).json({ error: "No later bus to wait for right now", code: "no_bus" });

    const alert = await SmokeBusAlert.findOneAndUpdate(
      { device: req.device, stop, no },
      {
        stopName: String(stopName ?? "").replace(/\s+/g, " ").trim().slice(0, 60),
        minutes,
        lang: LANGS.includes(lang) ? lang : "en",
        target: new Date(target),
        subscription: { endpoint: subscription.endpoint, keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth } },
        expires: new Date(Date.now() + LIFE_MS),
      },
      { upsert: true, new: true, runValidators: true }
    ).lean();
    watch(alert);
    res.json(brief(alert));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// {"stop":"09023","no":"143"}
router.post("/off", async (req, res) => {
  try {
    const { stop, no } = req.body ?? {};
    const alert = await SmokeBusAlert.findOneAndDelete({ device: req.device, stop: String(stop), no: String(no) });
    if (alert) watched.delete(String(alert._id));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
Object.assign(module.exports, { start, runOnce });
