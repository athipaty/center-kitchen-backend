// Brannoc's daily ore (Ember Ore and Glintstone): 3 of each a day per ACCOUNT, not per hero, so making or switching
// heroes (they all share the Warehouse) does not buy more. The day is the Thai date.
//
//  GET  /ore              (login) -> { day, emberore, glintstone, max }   how many were bought today
//  POST /ore/buy {id}     (login) -> the same after counting one more, or 409 { full: true, ... } when none are left
//
// The game takes the gold and gives the ore itself once the server says yes.
const express = require("express");
const EmberAccount = require("../../models/embervale/EmberAccount");
const { requireEmbervaleAuth } = require("../../utils/embervaleAuth");

const ORE_DAILY = 3;
const FIELD = { emberore: "oreEmber", glintstone: "oreGlint" };
const thaiDay = (ms = Date.now()) => new Date(ms + 7 * 3600e3).toISOString().slice(0, 10);
const view = (a, day) => a && a.oreDay === day
  ? { day, emberore: a.oreEmber || 0, glintstone: a.oreGlint || 0, max: ORE_DAILY }
  : { day, emberore: 0, glintstone: 0, max: ORE_DAILY };

function oreRouter({ Account = EmberAccount, auth = requireEmbervaleAuth, now = Date.now } = {}) {
  const r = express.Router();
  const PROJ = { oreDay: 1, oreEmber: 1, oreGlint: 1 };

  r.get("/ore", auth, async (req, res) => {
    try {
      const a = await Account.findById(req.ember.id, PROJ).lean();
      if (!a) return res.status(401).json({ error: "Account not found" });
      res.json(view(a, thaiDay(now())));
    } catch { res.status(500).json({ error: "Could not check the ore" }); }
  });

  r.post("/ore/buy", auth, async (req, res) => {
    const f = FIELD[req.body?.id];
    if (!f) return res.status(400).json({ error: "No such ore" });
    const day = thaiDay(now()), _id = req.ember.id;
    try {
      // a new day starts from zero
      await Account.updateOne({ _id, oreDay: { $ne: day } }, { $set: { oreDay: day, oreEmber: 0, oreGlint: 0 } });
      // one more, only while under the limit (one atomic step, so two taps or two devices cannot both get the last)
      const u = await Account.updateOne({ _id, oreDay: day, [f]: { $not: { $gte: ORE_DAILY } } }, { $inc: { [f]: 1 } });
      const a = await Account.findById(_id, PROJ).lean();
      if (!a) return res.status(401).json({ error: "Account not found" });
      if (!u.modifiedCount) return res.status(409).json({ full: true, ...view(a, day) });
      res.json({ ok: true, ...view(a, day) });
    } catch { res.status(500).json({ error: "Could not buy the ore" }); }
  });
  return r;
}

module.exports = { oreRouter, ORE_DAILY, thaiDay };
