const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const rateLimit = require("express-rate-limit");
const router = express.Router();
const EmberAccount = require("../../models/embervale/EmberAccount");
const { signEmbervaleToken, requireEmbervaleAuth } = require("../../utils/embervaleAuth");
const { onlineCount } = require("./socket");
const { reviewSave, mode: saveCheckMode } = require("./savecheck");
const { errorsRouter } = require("./errors");
const { journeyRouter } = require("./journey");
const { playRouter } = require("./playday");
const { leaderboardRouter } = require("./leaderboard");
const { feedbackRouter } = require("./feedback");
const { newsRouter } = require("./news");
const { testersRouter } = require("./testers");
const { deleteAccountData } = require("./accountdelete");
const notifyOwner = require("./notify");
notifyOwner.startOnlineWatch(onlineCount);

const USERNAME_RE = /^[a-z0-9_]{3,16}$/;
const MAX_SAVE_BYTES = 200_000;

const authLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many attempts. Please wait a few minutes." },
});
const saveLimiter = rateLimit({
  windowMs: 60_000,
  max: 90, // every storage move is a save too (shared storage), so allow a busy minute at the bank
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Saving too often. Slow down." },
});

function readCredentials(body) {
  const username = String(body?.username ?? "").trim().toLowerCase();
  const password = String(body?.password ?? "");
  if (!USERNAME_RE.test(username)) return { error: "Username must be 3-16 letters, numbers or _" };
  if (password.length < 6 || password.length > 100) return { error: "Password must be at least 6 characters" };
  return { username, password };
}

const session = (acct) => ({ token: signEmbervaleToken({ id: String(acct._id), username: acct.username }), username: acct.username });

// optional Google sign-in: GET /google-config, POST /google, POST /google/link
router.use(require("./google").googleRouter({ authLimiter, session, USERNAME_RE }));
router.use(require("./orebuy").oreRouter());

router.post("/register", authLimiter, async (req, res) => {
  try {
    const c = readCredentials(req.body);
    if (c.error) return res.status(400).json({ error: c.error });
    if (await EmberAccount.exists({ username: c.username })) return res.status(409).json({ error: "That username is taken" });
    const acct = await EmberAccount.create({ username: c.username, passwordHash: await bcrypt.hash(c.password, 10) });
    notifyOwner.newAccount(acct.username);
    res.status(201).json(session(acct));
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ error: "That username is taken" });
    res.status(500).json({ error: "Could not create the account" });
  }
});

router.post("/login", authLimiter, async (req, res) => {
  try {
    const c = readCredentials(req.body);
    if (c.error) return res.status(400).json({ error: "Wrong username or password" });
    const acct = await EmberAccount.findOne({ username: c.username });
    if (acct && !acct.passwordHash) return res.status(401).json({ error: "This account uses Google sign-in. Tap \"Sign in with Google\"." });
    if (!acct || !(await bcrypt.compare(c.password, acct.passwordHash))) return res.status(401).json({ error: "Wrong username or password" });
    res.json(session(acct));
  } catch {
    res.status(500).json({ error: "Could not log in" });
  }
});

// ---- characters: every account has CHAR_SLOTS slots, chosen with ?slot=0..5 (default 0).
// Slot 0 is the original "character" field, so saves made before slots existed stay where they are.
const CHAR_SLOTS = 6; // was 3 until v1.8.2 of the game; GET /characters returns this many slots
const STORAGE_MAX_ENTRIES = 400;
function slotOf(req) {
  const n = req.query?.slot === undefined ? 0 : Number(req.query.slot);
  return Number.isInteger(n) && n >= 0 && n < CHAR_SLOTS ? n : -1;
}
const charField = (n) => (n ? "character" + n : "character");
const savedField = (n) => charField(n) + "SavedAt";
const NO_ACCOUNT = { error: "Account not found. Please log in again." };

// Every slot in short (for the character select screen) plus the shared storage.
router.get("/characters", requireEmbervaleAuth, async (req, res) => {
  try {
    const proj = { username: 1, storage: 1, storageRev: 1, googleSub: 1 };
    // only the few fields the list shows are read, not each whole save (bag, storage, quests...): much less to load
    for (let n = 0; n < CHAR_SLOTS; n++) {
      for (const f of ["name", "lv", "jl", "cls", "look", "reborn", "zone", "ward"]) proj[charField(n) + ".p." + f] = 1;
      proj[savedField(n)] = 1;
    }
    const acct = await EmberAccount.findById(req.ember.id, proj).lean();
    if (!acct) return res.status(401).json(NO_ACCOUNT);
    const slots = [];
    for (let n = 0; n < CHAR_SLOTS; n++) {
      const c = acct[charField(n)], p = c && c.p;
      slots.push(p ? { name: p.name, lv: p.lv, jl: p.jl, cls: p.cls, look: p.look, reborn: p.reborn, zone: p.zone, ward: p.ward || null, savedAt: acct[savedField(n)] ?? null } : null);
    }
    res.json({ username: acct.username, google: !!acct.googleSub, slots, storage: acct.storage ?? null, storageRev: acct.storageRev || 0 });
  } catch {
    res.status(500).json({ error: "Could not load your characters" });
  }
});

router.get("/character", requireEmbervaleAuth, async (req, res) => {
  const n = slotOf(req);
  if (n < 0) return res.status(400).json({ error: "No such character slot" });
  try {
    const acct = await EmberAccount.findById(req.ember.id, { [charField(n)]: 1, [savedField(n)]: 1, username: 1, storage: 1, storageRev: 1 }).lean();
    if (!acct) return res.status(401).json(NO_ACCOUNT);
    // this screen is now the one playing this character: a new session id (see "live" in the account model)
    const sid = crypto.randomBytes(9).toString("base64url");
    await EmberAccount.updateOne({ _id: req.ember.id }, { $set: { [`live.${n}`]: sid } });
    res.json({ username: acct.username, slot: n, character: acct[charField(n)] ?? null, savedAt: acct[savedField(n)] ?? null,
      storage: acct.storage ?? null, storageRev: acct.storageRev || 0, sid, now: Date.now() });
  } catch {
    res.status(500).json({ error: "Could not load your character" });
  }
});

// Is this screen still the one playing the character? (a phone coming back from the background asks before you play on)
router.get("/character/live", requireEmbervaleAuth, async (req, res) => {
  const n = slotOf(req);
  if (n < 0) return res.status(400).json({ error: "No such character slot" });
  try {
    const acct = await EmberAccount.findById(req.ember.id, { live: 1 }).lean();
    if (!acct) return res.status(401).json(NO_ACCOUNT);
    res.json({ slot: n, sid: acct.live?.[n] ?? null });
  } catch {
    res.status(500).json({ error: "Could not check your character" });
  }
});

// Saves a character. With "storage" in the body it also replaces the shared storage, in the same write,
// but only if "storageRev" still matches (otherwise 409 with the current storage, and nothing is saved).
router.put("/character", requireEmbervaleAuth, saveLimiter, async (req, res) => {
  const n = slotOf(req);
  if (n < 0) return res.status(400).json({ error: "No such character slot" });
  try {
    const save = req.body?.character;
    const ok = save && typeof save === "object" && save.v === 1 && save.p && typeof save.p === "object" &&
      typeof save.p.name === "string" && save.p.name.length >= 1 && save.p.name.length <= 16;
    if (!ok) return res.status(400).json({ error: "Not a valid character save" });
    // a save from a screen that is no longer playing this character (it was opened on another device or tab since):
    // refused, so its old copy does not replace the newer one. Saves without an id (older games, moving guest
    // characters into the account) are taken as before.
    const sid = typeof req.body?.sid === "string" ? req.body.sid.slice(0, 40) : null;
    if (sid) {
      const cur = await EmberAccount.findById(req.ember.id, { live: 1 }).lean();
      if (!cur) return res.status(401).json(NO_ACCOUNT);
      const live = cur.live?.[n];
      if (live && live !== sid) return res.status(409).json({ error: "This character was opened on another device, so this screen is out of date.", stale: true });
    }
    const storage = req.body?.storage;
    if (storage !== undefined && (!Array.isArray(storage) || storage.length > STORAGE_MAX_ENTRIES || storage.some((e) => !e || typeof e !== "object")))
      return res.status(400).json({ error: "Not a valid storage" });
    if (JSON.stringify(save).length + (storage ? JSON.stringify(storage).length : 0) > MAX_SAVE_BYTES)
      return res.status(413).json({ error: "Save is too large" });
    // (anti-cheat step 1) look at this save next to the stored one; only a few fields of the stored one are read
    if (saveCheckMode() !== "off") {
      const f = charField(n), proj = { username: 1, ckGold: 1, [savedField(n)]: 1 };
      for (const k of ["name", "lv", "gold", "reborn"]) proj[`${f}.p.${k}`] = 1;
      const acct = await EmberAccount.findById(req.ember.id, proj).lean();
      if (!acct) return res.status(401).json(NO_ACCOUNT);
      const { refuse } = await reviewSave({ acct, n, save, storage, username: acct.username, prevSavedAt: acct[savedField(n)], prev: acct[f] });
      if (refuse) return res.status(422).json({ error: "This save was refused: it does not look possible in the game.", refused: true, reason: refuse });
    }
    const set = { [charField(n)]: save, [savedField(n)]: new Date(), ckGold: 0 };
    const filter = { _id: req.ember.id };
    let rev;
    if (storage !== undefined) {
      rev = Math.max(0, Math.floor(Number(req.body.storageRev) || 0));
      filter.storageRev = rev === 0 ? { $in: [0, null] } : rev; // accounts made before storageRev have no field
      set.storage = storage;
      set.storageRev = rev + 1;
    }
    const r = await EmberAccount.updateOne(filter, set);
    if (!r.matchedCount) {
      const acct = await EmberAccount.findById(req.ember.id, { storage: 1, storageRev: 1 }).lean();
      if (!acct) return res.status(401).json(NO_ACCOUNT);
      return res.status(409).json({ error: "Your storage was changed by another of your characters. Try again.", storage: acct.storage ?? null, storageRev: acct.storageRev || 0 });
    }
    res.json(storage !== undefined ? { ok: true, slot: n, storageRev: rev + 1 } : { ok: true, slot: n });
  } catch {
    res.status(500).json({ error: "Could not save your character" });
  }
});

router.delete("/character", requireEmbervaleAuth, async (req, res) => {
  const n = slotOf(req);
  if (n < 0) return res.status(400).json({ error: "No such character slot" });
  try {
    await EmberAccount.updateOne({ _id: req.ember.id }, { [charField(n)]: null, [savedField(n)]: null });
    res.json({ ok: true, slot: n });
  } catch {
    res.status(500).json({ error: "Could not delete the character" });
  }
});

// Delete the whole account (Google Play requires players can do this from the game and from a web page).
// Asks for the username and password again, so it works without a token and a stolen token alone cannot do it.
// Removes the account (every character and the shared storage), its market listings and unclaimed sales, and takes
// it out of its guild (an officer or the longest member leads on; an empty guild is removed).
router.post("/account/delete", authLimiter, async (req, res) => {
  try {
    const c = readCredentials(req.body);
    if (c.error) return res.status(400).json({ error: "Wrong username or password" });
    if (req.body?.confirm !== "DELETE") return res.status(400).json({ error: "Type DELETE to confirm" });
    const acct = await EmberAccount.findOne({ username: c.username });
    if (acct && !acct.passwordHash) return res.status(401).json({ error: "This account uses Google sign-in. Tap \"Sign in with Google\"." });
    if (!acct || !(await bcrypt.compare(c.password, acct.passwordHash))) return res.status(401).json({ error: "Wrong username or password" });
    await deleteAccountData(acct);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Could not delete the account" });
  }
});

// Error reports from players' games, and admin backups (routes/embervale/errors.js)
router.use(errorsRouter);
// New players' first days: what they did and where they stopped (routes/embervale/journey.js)
router.use(journeyRouter);
// One small play summary per device and day, for everyone (routes/embervale/playday.js)
router.use(playRouter);

// Leaderboards: top 50 in four lists and last season's Hall of Fame (routes/embervale/leaderboard.js)
router.use(leaderboardRouter);
// Feedback notes from players (routes/embervale/feedback.js)
router.use(feedbackRouter);
// News on the gate arch between Hearthvale and Aurelmark (routes/embervale/news.js)
router.use(newsRouter);
// Android closed-test sign-ups, private to admins (routes/embervale/testers.js)
router.use(testersRouter);

// Public: how many players are connected (for a landing page or the title screen).
router.get("/status", (req, res) => res.json({ online: onlineCount() }));

module.exports = router;
