// Embervale save checks (game repo docs/ANTICHEAT-PLAN.md, step 1).
// The game runs on the player's device and sends whole saves; this looks at each save next to the one before it
// and finds what cannot happen in honest play.
//   hard: impossible in any honest save (an item that does not exist, stats past what the level gives, level 200).
//   soft: only unusual (a big jump in level or gold since the last save). Never refused, only written down.
// EMBERVALE_SAVECHECK picks what happens: "log" (default) saves everything and writes flags; "enforce" also refuses
// saves with a hard problem (HTTP 422, the last good save stays); "off" skips the checks.
// The item list and the rules come from the game: tools/export-items.js writes items.json.
const EmberAccount = require("../../models/embervale/EmberAccount");
const EmberFlag = require("../../models/embervale/EmberFlag");

let ITEMS = null, RULES = { statStart: 24, rebirthPts: 100, maxLv: 99, maxRefine: 10, jobMaxNovice: 10, jobMax: 50 };
try { const j = require("./items.json"); ITEMS = new Set(j.items); RULES = { ...RULES, ...j.rules }; } catch { /* no list yet: ids are not checked */ }

const mode = () => { const m = String(process.env.EMBERVALE_SAVECHECK || "log").toLowerCase(); return m === "off" || m === "enforce" ? m : "log"; };
const MAX_STACK = 99999, MAX_GOLD = 2e9, STAT_SLACK = 5;
const isInt = (v) => Number.isInteger(v);

// stat points a hero of this level can have had in all (spent + unspent)
function statBudget(lv, reborn) {
  let n = reborn ? RULES.rebirthPts : RULES.statStart;
  for (let l = 2; l <= lv; l++) n += Math.floor(l / 5) + 3 + (reborn ? 1 : 0);
  return n;
}
const statCost = (v) => Math.floor((v - 1) / 10) + 2;
function statSpent(v) { let n = 0; for (let u = 1; u < v; u++) n += statCost(u); return n; }

// every item entry the save carries: bag, worn gear, the hero's own storage, the cart, and sigils inside gear
function entriesOf(p, storage) {
  const out = [];
  const add = (e, where) => { if (e) out.push({ e, where }); };
  for (const e of Array.isArray(p.inv) ? p.inv : []) add(e, "bag");
  for (const e of Object.values(p.eq && typeof p.eq === "object" ? p.eq : {})) add(e, "worn");
  for (const e of Array.isArray(p.storage) ? p.storage : []) add(e, "storage");
  for (const e of Array.isArray(storage) ? storage : []) add(e, "shared storage");
  for (const e of Array.isArray(p.cart) ? p.cart : []) add(e, "cart");
  return out;
}

// prev: the stored save's p (or null), next: the new save's p, ctx: { minutes since the last save, credit: gold the
// server gave since (trades, shops), storage: shared storage sent with this save }
function checkSave(prev, next, ctx = {}) {
  const hard = [], soft = [];
  const lv = next.lv, jl = next.jl;
  if (!isInt(lv) || lv < 1 || lv > RULES.maxLv) hard.push(`level ${lv}`);
  const jmax = next.cls === "novice" ? RULES.jobMaxNovice : RULES.jobMax;
  if (!isInt(jl) || jl < 1 || jl > jmax) hard.push(`job level ${jl}`);
  if (typeof next.gold !== "number" || !Number.isFinite(next.gold) || next.gold < 0 || next.gold > MAX_GOLD) hard.push(`gold ${next.gold}`);

  // stats: what is spent plus what is left cannot be more than the level gives
  const st = next.st && typeof next.st === "object" ? next.st : {};
  let spent = 0, badStat = false;
  for (const k of ["str", "agi", "vit", "int", "dex", "luk"]) {
    const v = st[k];
    if (!isInt(v) || v < 1 || v > 999) { badStat = true; continue; }
    spent += statSpent(v);
  }
  const free = next.statPts ?? 0;
  if (badStat || !isInt(free) || free < 0) hard.push("stats are not whole numbers");
  else if (isInt(lv)) {
    const budget = statBudget(lv, !!next.reborn);
    if (spent + free > budget + STAT_SLACK) hard.push(`stat points ${spent + free} (level ${lv} gives ${budget})`);
  }

  // items: known ids, sensible stacks and refines
  const unknown = new Set();
  for (const { e, where } of entriesOf(next, ctx.storage)) {
    if (typeof e !== "object") { hard.push(`odd entry in ${where}`); continue; }
    const id = String(e.id || "");
    if (ITEMS && !ITEMS.has(id)) unknown.add(id.slice(0, 24));
    if (e.n !== undefined && (!isInt(e.n) || e.n < 1 || e.n > MAX_STACK)) hard.push(`stack of ${e.n} ${id}`);
    if (e.r !== undefined && (!isInt(e.r) || e.r < 0 || e.r > RULES.maxRefine)) hard.push(`${id} refined to +${e.r}`);
    if (ITEMS && Array.isArray(e.s)) for (const s of e.s) if (s != null && !ITEMS.has(String(s))) unknown.add(String(s).slice(0, 24));
  }
  if (unknown.size) hard.push(`unknown items: ${[...unknown].slice(0, 5).join(", ")}`);

  // compared with the save before it (same hero; a rebirth starts again at level 1)
  if (prev && typeof prev === "object" && prev.name === next.name && isInt(prev.lv) && isInt(lv)) {
    const min = Math.max(0, ctx.minutes || 0), rebirth = !prev.reborn && !!next.reborn;
    if (!rebirth) {
      if (lv - prev.lv > 5 + 3 * min) soft.push(`level ${prev.lv} → ${lv} in ${Math.round(min)} min`);
      if (lv < prev.lv) soft.push(`level went down ${prev.lv} → ${lv}`);
    }
    const g0 = typeof prev.gold === "number" ? prev.gold : 0, gain = (next.gold || 0) - g0 - (ctx.credit || 0);
    const allow = 50000 + 3000 * Math.max(1, lv) * Math.max(1, min);
    if (gain > allow) soft.push(`gold +${Math.round(gain)} in ${Math.round(min)} min`);
  }
  return { hard, soft };
}

// run the checks for a save about to be stored; returns { refuse: reason or null, credit } and writes a flag
async function reviewSave({ acct, n, save, storage, username, prevSavedAt, prev }) {
  const m = mode();
  if (m === "off") return { refuse: null };
  const minutes = prevSavedAt ? (Date.now() - new Date(prevSavedAt).getTime()) / 60000 : 0;
  let r;
  try { r = checkSave(prev?.p || null, save.p, { minutes, credit: acct?.ckGold || 0, storage }); }
  catch { return { refuse: null }; } // a bug here must never stop a save
  const refuse = m === "enforce" && r.hard.length ? r.hard[0] : null;
  if (r.hard.length || r.soft.length) await flag({ username, slot: n, name: save.p.name, lv: save.p.lv, hard: r.hard, soft: r.soft, refused: !!refuse });
  return { refuse };
}

// write a flag, but not the same one again within an hour
async function flag(f) {
  try {
    const key = [...f.hard, ...f.soft].map((x) => x.replace(/\d+/g, "#")).sort().join("|");
    const recent = await EmberFlag.findOne({ username: f.username, slot: f.slot, key, createdAt: { $gt: new Date(Date.now() - 3600_000) } }).lean();
    if (recent) return;
    await EmberFlag.create({ ...f, key });
    console.warn(`[embervale] save flag ${f.username}#${f.slot} ${f.name}: ${[...f.hard, ...f.soft].join("; ")}${f.refused ? " (refused)" : ""}`);
  } catch { /* flags are best effort */ }
}

// gold the server itself handed over (trades, player shops), so the next save's gold jump is not counted against it
async function creditGold(username, gold) {
  if (!username || !(gold > 0)) return;
  try { await EmberAccount.updateOne({ username }, { $inc: { ckGold: gold } }); } catch { /* best effort */ }
}

module.exports = { checkSave, reviewSave, creditGold, statBudget, mode, _rules: () => RULES, _items: () => ITEMS };
