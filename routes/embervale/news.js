// Embervale gate news: the notice board on the arch between Hearthvale and Aurelmark (game js/gatenews.js).
//  GET    /news       the current news (anyone); says whether you may write it
//  POST   /news       add a post (admins only)
//  PUT    /news/:id   change a post (admins only)
//  DELETE /news/:id   remove a post (admins only)
const express = require("express");
const mongoose = require("mongoose");
const EmberNews = require("../../models/embervale/EmberNews");
const { verifyEmbervaleToken, requireEmbervaleAuth } = require("../../utils/embervaleAuth");
const { isAdminName } = require("./mod");

const router = express.Router();
const MAX_TITLE = 60, MAX_TEXT = 500, SHOW = 20;
const clean = (t, n) => String(t ?? "").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, n);
function whoAmI(req) {
  const h = req.headers.authorization;
  if (!h || !h.startsWith("Bearer ")) return null;
  try { return verifyEmbervaleToken(h.slice(7)).username || null; } catch { return null; }
}
const out = (n) => ({ id: String(n._id), title: n.title, titleTh: n.titleTh, text: n.text, textTh: n.textTh, pin: !!n.pin, at: n.at, edited: n.edited });
const fields = (b) => ({ title: clean(b.title, MAX_TITLE), titleTh: clean(b.titleTh, MAX_TITLE), text: clean(b.text, MAX_TEXT), textTh: clean(b.textTh, MAX_TEXT), pin: !!b.pin });
const adminOnly = (req, res, next) => (isAdminName(req.ember && req.ember.username) ? next() : res.status(403).json({ error: "Only admins can post news" }));

router.get("/news", async (req, res) => {
  try {
    const me = whoAmI(req);
    const list = await EmberNews.find({}).sort({ pin: -1, at: -1 }).limit(SHOW).lean();
    res.json({ news: list.map(out), admin: !!me && isAdminName(me), maxTitle: MAX_TITLE, maxText: MAX_TEXT });
  } catch { res.status(500).json({ error: "Could not load the news" }); }
});

router.post("/news", requireEmbervaleAuth, adminOnly, async (req, res) => {
  try {
    const f = fields(req.body || {});
    if (!f.title) return res.status(400).json({ error: "The headline is empty" });
    const n = await EmberNews.create({ ...f, by: req.ember.username });
    res.json({ post: out(n.toObject()) });
  } catch { res.status(500).json({ error: "Could not save the news" }); }
});

router.put("/news/:id", requireEmbervaleAuth, adminOnly, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Not found" });
    const f = fields(req.body || {});
    if (!f.title) return res.status(400).json({ error: "The headline is empty" });
    const n = await EmberNews.findByIdAndUpdate(req.params.id, { ...f, edited: new Date() }, { new: true }).lean();
    if (!n) return res.status(404).json({ error: "Not found" });
    res.json({ post: out(n) });
  } catch { res.status(500).json({ error: "Could not save the news" }); }
});

router.delete("/news/:id", requireEmbervaleAuth, adminOnly, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Not found" });
    await EmberNews.deleteOne({ _id: req.params.id });
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "Could not remove the news" }); }
});

module.exports = { newsRouter: router };
