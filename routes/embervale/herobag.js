// Embervale: change a hero's saved copy on the server (anti-cheat step 2, trades and player shops).
// Trades and shop sales are applied to the saved heroes here, not taken on the game's word: what a player offers
// or sells must be in their saved bag (and their saved gold), and it is moved from one saved hero to the other.
// The game saves just before it asks, and after it hears the result it saves the same change it made on its side.
const EmberAccount = require("../../models/embervale/EmberAccount");

const CHAR_SLOTS = 6;
const charField = (n) => (n ? "character" + n : "character");
const slotIn = (v) => { const n = Number(v); return Number.isInteger(n) && n >= 0 && n < CHAR_SLOTS ? n : -1; };
const sameSigils = (a, b) => { const x = (Array.isArray(a) ? a : []).map((v) => v ?? null), y = (Array.isArray(b) ? b : []).map((v) => v ?? null);
  return x.length === y.length && x.every((v, i) => v === y[i]); };
const isStack = (e) => e && e.n !== undefined;
const sameGear = (a, e) => a && typeof a === "object" && a.id === e.id && a.n === undefined && (a.r || 0) === (e.r || 0) && sameSigils(a.s, e.s);

// take items out of a bag (a copy): stacks may come from several entries; false when the bag does not hold them all
function takeFrom(inv, items) {
  const bag = inv.map((a) => (a && typeof a === "object" ? { ...a } : a));
  for (const e of items) {
    if (isStack(e)) {
      let need = e.n;
      const have = bag.reduce((t, a) => t + (a && a.id === e.id && Number.isInteger(a.n) ? a.n : 0), 0);
      if (have < need) return null;
      for (let i = bag.length - 1; i >= 0 && need > 0; i--) {
        const a = bag[i];
        if (!(a && a.id === e.id && Number.isInteger(a.n))) continue;
        const k = Math.min(a.n, need); a.n -= k; need -= k;
        if (a.n <= 0) bag.splice(i, 1);
      }
    } else {
      const i = bag.findIndex((a) => sameGear(a, e));
      if (i < 0) return null;
      bag.splice(i, 1);
    }
  }
  return bag;
}

// does the saved hero hold these items (and this much gold)?
async function heroHolds(username, n, items, gold = 0) {
  const f = charField(n);
  const acct = await EmberAccount.findOne({ username }, { [f + ".p.inv"]: 1, [f + ".p.gold"]: 1 }).lean();
  const p = acct?.[f]?.p;
  return !!(p && Array.isArray(p.inv) && (Number(p.gold) || 0) >= gold && takeFrom(p.inv, items));
}

// take items and gold out of the saved hero, all or nothing. The write only happens if the bag is still the one read
// and the gold is still there (a save in between makes it read again).
async function heroTake(username, n, items, gold = 0) {
  const f = charField(n), fi = f + ".p.inv", fg = f + ".p.gold";
  for (let tries = 0; tries < 3; tries++) {
    const acct = await EmberAccount.findOne({ username }, { [fi]: 1, [fg]: 1 }).lean();
    const p = acct?.[f]?.p;
    if (!p || !Array.isArray(p.inv) || typeof p.gold !== "number" || p.gold < gold) return false;
    const next = takeFrom(p.inv, items);
    if (!next) return false;
    const r = await EmberAccount.updateOne({ username, [fi]: p.inv, [fg]: { $gte: gold } }, { $set: { [fi]: next }, $inc: { [fg]: -gold } });
    if (r.matchedCount) return true;
  }
  return false;
}

// put items and gold into the saved hero (only if there is one in that slot)
async function heroGive(username, n, items, gold = 0) {
  const f = charField(n), upd = { $inc: { [f + ".p.gold"]: gold } };
  if (items.length) upd.$push = { [f + ".p.inv"]: { $each: items } };
  const r = await EmberAccount.updateOne({ username, [f + ".p"]: { $exists: true } }, upd);
  return !!r.matchedCount;
}

module.exports = { slotIn, takeFrom, heroHolds, heroTake, heroGive };
