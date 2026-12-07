// Embervale feedback board: notes players leave with Wren the Listener in Hearthvale (game js/feedback.js).
//  GET    /feedback       the newest notes (anyone); with a login, your own are marked "mine"
//  POST   /feedback       write a note (login; at most MAX_MINE notes per account)
//  PUT    /feedback/:id   change the text of your own note
//  DELETE /feedback/:id   remove your own note (admins can remove any)
//  POST   /feedback/:id/replies        answer a note (login; anyone, the poster too)
//  PUT    /feedback/:id/replies/:rid   change your own reply
//  DELETE /feedback/:id/replies/:rid   remove your own reply (admins can remove any)
// (game v2.3.112) every note and reply gets a translation into the other language (Thai <-> English), made once in the
// background after it is written or changed and stored with it; GET also fills in a few older ones each time.
const express = require("express");
const mongoose = require("mongoose");
const rateLimit = require("express-rate-limit");
const EmberFeedback = require("../../models/embervale/EmberFeedback");
const { verifyEmbervaleToken, requireEmbervaleAuth } = require("../../utils/embervaleAuth");
const { isAdminName } = require("./mod");
const { targetOf, translateText } = require("../../utils/embervale/translate");

const router = express.Router();
const MAX_TEXT = 300, MAX_MINE = 5, SHOW = 60, MAX_REPLIES = 60;
const clean = (t, n) => String(t ?? "").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, n);
const writeLimiter = rateLimit({ windowMs: 10 * 60_000, max: 15, standardHeaders: true, legacyHeaders: false, message: { error: "Too many notes at once. Try again in a few minutes." } });

function whoAmI(req) {
  const h = req.headers.authorization;
  if (!h || !h.startsWith("Bearer ")) return null;
  try { return verifyEmbervaleToken(h.slice(7)).username || null; } catch { return null; }
}
// the stored translation, only while it still matches the text
const trOf = (d) => (d.tr && d.tr.text && d.tr.src === d.text ? { to: d.tr.to, text: d.tr.text } : null);
const needsTr = (d) => !!targetOf(d.text) && !trOf(d);
const outR = (r, n, me) => ({ id: String(r._id), name: r.name, text: r.text, tr: trOf(r), at: r.at, edited: r.edited, mine: !!me && r.user === me, poster: r.user === n.user });
const out = (n, me) => ({ id: String(n._id), name: n.name, text: n.text, tr: trOf(n), at: n.at, edited: n.edited, mine: !!me && n.user === me,
  replies: (n.replies || []).map((r) => outR(r, n, me)) });

// translate whatever a note (and its replies) still lacks; one job per note at a time. Each result is saved only if
// the text is still the one that was translated, so an edit made meanwhile is never overwritten.
const busy = new Set();
async function fillTr(id) {
  id = String(id); if (busy.has(id)) return; busy.add(id);
  try {
    const n = await EmberFeedback.findById(id).lean(); if (!n) return;
    if (needsTr(n)) {
      const to = targetOf(n.text), text = await translateText(n.text, to);
      if (text) await EmberFeedback.updateOne({ _id: n._id, text: n.text }, { $set: { tr: { to, text, src: n.text } } });
    }
    for (const r of n.replies || []) {
      if (!needsTr(r)) continue;
      const to = targetOf(r.text), text = await translateText(r.text, to);
      if (text) await EmberFeedback.updateOne({ _id: n._id, replies: { $elemMatch: { _id: r._id, text: r.text } } }, { $set: { "replies.$.tr": { to, text, src: r.text } } });
    }
  } catch (e) { console.warn("[embervale feedback tr]", e && e.message); }
  finally { busy.delete(id); }
}
const later = (id) => setImmediate(() => { fillTr(id); });

router.get("/feedback", async (req, res) => {
  try {
    const me = whoAmI(req);
    const list = await EmberFeedback.find({}).sort({ at: -1 }).limit(SHOW).lean();
    // older notes without a translation yet: a few at a time, in the background
    list.filter((n) => needsTr(n) || (n.replies || []).some(needsTr)).slice(0, 4).forEach((n) => later(n._id));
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
    res.json({ note: out(n.toObject(), user) }); later(n._id);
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
    res.json({ note: out(n.toObject(), user) }); later(n._id);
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

// ---- replies ----
function ownReply(n, req, res) {
  const r = mongoose.isValidObjectId(req.params.rid) && n.replies.id(req.params.rid);
  if (!r) { res.status(404).json({ error: "That reply is gone" }); return null; }
  return r;
}

router.post("/feedback/:id/replies", requireEmbervaleAuth, writeLimiter, async (req, res) => {
  try {
    const user = req.ember.username; if (!user) return res.status(401).json({ error: "Please log in" });
    const n = await own(req, res); if (!n) return;
    const text = clean(req.body && req.body.text, MAX_TEXT);
    if (!text) return res.status(400).json({ error: "Write something first" });
    if (n.replies.length >= MAX_REPLIES) return res.status(400).json({ error: "This note has too many replies. Start a new note instead." });
    n.replies.push({ user, name: clean(req.body.name, 24) || user, text });
    await n.save();
    res.json({ note: out(n.toObject(), user) }); later(n._id);
  } catch { res.status(500).json({ error: "Could not save the reply" }); }
});

router.put("/feedback/:id/replies/:rid", requireEmbervaleAuth, writeLimiter, async (req, res) => {
  try {
    const user = req.ember.username, n = await own(req, res); if (!n) return;
    const r = ownReply(n, req, res); if (!r) return;
    if (r.user !== user) return res.status(403).json({ error: "You can only change your own replies" });
    const text = clean(req.body && req.body.text, MAX_TEXT);
    if (!text) return res.status(400).json({ error: "Write something first" });
    r.text = text; r.edited = new Date(); await n.save();
    res.json({ note: out(n.toObject(), user) }); later(n._id);
  } catch { res.status(500).json({ error: "Could not save the reply" }); }
});

router.delete("/feedback/:id/replies/:rid", requireEmbervaleAuth, async (req, res) => {
  try {
    const user = req.ember.username, n = await own(req, res); if (!n) return;
    const r = ownReply(n, req, res); if (!r) return;
    if (r.user !== user && !isAdminName(user)) return res.status(403).json({ error: "You can only remove your own replies" });
    r.deleteOne(); await n.save();
    res.json({ note: out(n.toObject(), user) });
  } catch { res.status(500).json({ error: "Could not remove the reply" }); }
});

module.exports = { feedbackRouter: router };
