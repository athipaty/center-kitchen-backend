// Sigilheart Android testers: players sign up with the email of their Google account to join the closed test on
// Google Play (game js/testers.js). The list is private: only admins can see it, to paste into the Play Console.
//  POST   /testers       sign up (anyone; one entry per email, signing up again just updates it)
//  GET    /testers       the list (admins only)
//  POST   /testers/ready the game asks "can this player install the app now?": yes once an admin marked the email as added
//  POST   /testers/added mark emails as put in the Play Console, or undo it: {ids, on} (admins only)
//  DELETE /testers/:id   remove someone (admins only)
//  DELETE /testers       remove everyone, after the test (admins only)
const express = require("express");
const mongoose = require("mongoose");
const rateLimit = require("express-rate-limit");
const EmberTester = require("../../models/embervale/EmberTester");
const { verifyEmbervaleToken, requireEmbervaleAuth } = require("../../utils/embervaleAuth");
const { isAdminName } = require("./mod");
const { newTester } = require("./notify");

const router = express.Router();
const MAX = 1000;
const EMAIL_RE = /^[^\s@<>"']{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,}$/;
const signLimiter = rateLimit({ windowMs: 10 * 60_000, max: 8, standardHeaders: true, legacyHeaders: false, message: { error: "Too many sign-ups at once. Try again in a few minutes." } });
const readyLimiter = rateLimit({ windowMs: 10 * 60_000, max: 30, standardHeaders: true, legacyHeaders: false, message: { error: "Too many" } });
function whoAmI(req) {
  const h = req.headers.authorization;
  if (!h || !h.startsWith("Bearer ")) return null;
  try { return verifyEmbervaleToken(h.slice(7)).username || null; } catch { return null; }
}
const adminOnly = (req, res, next) => (isAdminName(req.ember && req.ember.username) ? next() : res.status(403).json({ error: "Only admins can see the tester list" }));

router.post("/testers", signLimiter, async (req, res) => {
  try {
    const email = String((req.body && req.body.email) || "").trim().toLowerCase().slice(0, 254);
    const name = String((req.body && req.body.name) || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 24);
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "That doesn't look like an email address" });
    const have = await EmberTester.findOne({ email }).lean();
    if (!have && (await EmberTester.estimatedDocumentCount()) >= MAX) return res.status(409).json({ error: "The tester list is full. Thank you!" });
    await EmberTester.updateOne({ email }, { $set: { name, user: whoAmI(req) || "" }, $setOnInsert: { email, at: new Date() } }, { upsert: true });
    res.json({ ok: true, again: !!have });
    if (!have) EmberTester.countDocuments().then((n) => newTester(n)).catch(() => {}); // tell the owner's phone (a number only)
  } catch { res.status(500).json({ error: "Could not sign you up" }); }
});

// the email saved on the player's device decides; without one, the last sign-up made with this game account
router.post("/testers/ready", readyLimiter, async (req, res) => {
  try {
    const email = String((req.body && req.body.email) || "").trim().toLowerCase().slice(0, 254), user = whoAmI(req);
    let t = null;
    if (email) { if (EMAIL_RE.test(email)) t = await EmberTester.findOne({ email }).lean(); }
    else if (user) t = await EmberTester.findOne({ user }).sort({ at: -1 }).lean();
    res.json({ ready: !!(t && t.added) });
  } catch { res.status(500).json({ error: "Could not check" }); }
});

router.post("/testers/added", requireEmbervaleAuth, adminOnly, async (req, res) => {
  try {
    const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).slice(0, MAX).map(String).filter((id) => mongoose.isValidObjectId(id));
    await EmberTester.updateMany({ _id: { $in: ids } }, { $set: { added: req.body.on === false ? null : new Date() } });
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "Could not save" }); }
});

router.get("/testers", requireEmbervaleAuth, adminOnly, async (req, res) => {
  try {
    const list = await EmberTester.find({}).sort({ at: 1 }).lean();
    res.json({ testers: list.map(t => ({ id: String(t._id), email: t.email, name: t.name, user: t.user, at: t.at, added: !!t.added })) });
  } catch { res.status(500).json({ error: "Could not load the list" }); }
});

router.delete("/testers", requireEmbervaleAuth, adminOnly, async (req, res) => {
  try { const r = await EmberTester.deleteMany({}); res.json({ ok: true, removed: r.deletedCount || 0 }); }
  catch { res.status(500).json({ error: "Could not remove" }); }
});

router.delete("/testers/:id", requireEmbervaleAuth, adminOnly, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Not found" });
    await EmberTester.deleteOne({ _id: req.params.id });
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "Could not remove" }); }
});

module.exports = { testersRouter: router };
