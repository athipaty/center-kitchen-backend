// Embervale feedback board: notes players leave with Wren the Listener in Hearthvale (game js/feedback.js).
//  GET    /feedback       the newest notes (anyone); with a login, your own are marked "mine"
//  POST   /feedback       write a note (login; at most MAX_MINE notes per account)
//  PUT    /feedback/:id   change the text of your own note
//  DELETE /feedback/:id   remove your own note (admins can remove any)
const express = require("express");
const mongoose = require("mongoose");
const rateLimit = require("express-rate-limit");
const EmberFeedback = require("../../models/embervale/EmberFeedback");
const { verifyEmbervaleToken, requireEmbervaleAuth } = require("../../utils/embervaleAuth");
const { isAdminName } = require("./mod");

const router = express.Router();
const MAX_TEXT = 300, MAX_MINE = 5, SHOW = 60;
const clean = (t, n) => String(t ?? "").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, n);
const writeLimiter = rateLimit({ windowMs: 10 * 60_000, max: 15, standardHeaders: true, legacyHeaders: false, message: { error: "Too many notes at once. Try again in a few minutes." } });

function whoAmI(req) {
  const h = req.headers.authorization;
  if (!h || !h.startsWith("Bearer ")) return null;
  try { return verifyEmbervaleToken(h.slice(7)).username || null; } catch { return null; }
}
const out = (n, me) => ({ id: String(n._id), name: n.name, text: n.text, at: n.at, edited: n.edited, mine: !!me && n.user === me });

router.get("/feedback", async (req, res) => {
  try {
    const me = whoAmI(req);
    const list = await EmberFeedback.find({}).sort({ at: -1 }).limit(SHOW).lean();
    res.json({ notes: list.map((n) => out(n, me)), admin: !!me && isAdminName(me), max: MAX_MINE, maxText: MAX_TEXT });
  } catch { res.status(500).json({ error: "Could not load the notes" }); }
});

router.post("/feedback", requireEmbervaleAuth, writeLimiter, async (req, res) => {
  try {
    const user = req.ember.username; if (!user) return res.status(401).json({ error: "Please log in" });
    const text = clean(req.body && req.body.text, MAX_TEXT);
    if (!text) return res.status(400).json({ error: "Write something first" });
    if (await EmberFeedback.countDocuments({ user }) >= MAX_MINE) return res.status(400).json({ error: `You already have ${MAX_MINE} notes. Change or remove one first.` });
    const n = await EmberFeedback.create({ user, name: clean(req.body.name, 24) || user, text, v: clean(req.body.v, 16) });
    res.json({ note: out(n.toObject(), user) });
  } catch { res.status(500).json({ error: "Could not save the note" }); }
});

async function own(req, res) {
  const id = req.params.id;
  if (!mongoose.isValidObjectId(id)) { res.status(404).json({ error: "That note is gone" }); return null; }
  const n = await EmberFeedback.findById(id);
  if (!n) { res.status(404).json({ error: "That note is gone" }); return null; }
  return n;
}

router.put("/feedback/:id", requireEmbervaleAuth, writeLimiter, async (req, res) => {
  try {
    const user = req.ember.username, n = await own(req, res); if (!n) return;
    if (n.user !== user) return res.status(403).json({ error: "You can only change your own notes" });
    const text = clean(req.body && req.body.text, MAX_TEXT);
    if (!text) return res.status(400).json({ error: "Write something first" });
    n.text = text; n.edited = new Date(); await n.save();
    res.json({ note: out(n.toObject(), user) });
  } catch { res.status(500).json({ error: "Could not save the note" }); }
});

router.delete("/feedback/:id", requireEmbervaleAuth, async (req, res) => {
  try {
    const user = req.ember.username, n = await own(req, res); if (!n) return;
    if (n.user !== user && !isAdminName(user)) return res.status(403).json({ error: "You can only remove your own notes" });
    await n.deleteOne();
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "Could not remove the note" }); }
});

module.exports = { feedbackRouter: router };
