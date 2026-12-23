// Embervale trading and player shops. The server is the referee: it holds both sides of a
// trade and only completes it when both players have locked their offer and pressed Trade,
// and it keeps shop stock counts so two buyers can never get the same last item.
// Every handler is wrapped and rate limited so a bad message only fails that socket.
// (anti-cheat, v2.3.177 of the game) both need an account: what is offered or sold must be in the saved hero, and the
// server moves it from one saved hero to the other (herobag.js), so a changed game cannot hand over what it does not have.
const MSGS_PER_SEC = 8;
const NEAR = 400;          // players must stand this close to trade or buy
const MAX_OFFER = 10;      // items per side of a trade
const MAX_SHOP = 12;       // listings per shop
const MAX_GOLD = 1e9;

const { slotIn, heroHolds, heroTake, heroGive } = require("./herobag");
// take from a saved hero, looking again a few times while a save that was just sent arrives
async function takeSoon(username, n, items, gold) {
  for (let i = 0; i < 5; i++) {
    if (await heroTake(username, n, items, gold)) return true;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}
const trades = new Map();  // socket id -> trade (both members point at the same object)
const shops = new Map();   // socket id -> { title, items: Map<k, { k, e, n, price }> }

const clean = (t, n) => String(t ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, n);
const int = (v, max) => Math.max(0, Math.min(max, Math.floor(Number(v) || 0)));
const nameOf = (s) => clean(s?.data?.presence?.n, 16) || "Traveller";
const near = (a, b) => {
  const p = a?.data?.presence, q = b?.data?.presence;
  return !!(p && q && p.z === q.z && Math.hypot((+p.x || 0) - (+q.x || 0), (+p.y || 0) - (+q.y || 0)) <= NEAR);
};
// an item as the game stores it: a stack {id, n} or a single piece of gear {id, s: [sigils], r: refine}
function entry(e) {
  if (!e || typeof e !== "object") return null;
  const id = clean(e.id, 24);
  if (!/^[a-z0-9_]+$/.test(id)) return null;
  if (e.n !== undefined) { const n = int(e.n, 30000); return n >= 1 ? { id, n } : null; }
  return { id, s: (Array.isArray(e.s) ? e.s : []).slice(0, 4).map((x) => (x == null ? null : clean(x, 24))), r: int(e.r, 10) };
}
const blankOffer = () => ({ items: [], gold: 0, locked: false, ok: false });

function attachTrade(socket, ns) {
  let tokens = MSGS_PER_SEC, last = Date.now();
  const allow = () => {
    const now = Date.now();
    tokens = Math.min(MSGS_PER_SEC, tokens + ((now - last) / 1000) * MSGS_PER_SEC);
    last = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
  const on = (ev, fn) => socket.on(ev, (msg) => { try { if (allow()) Promise.resolve(fn(msg || {})).catch(() => {}); } catch { /* ignore bad message */ } });
  const NEED_ACCOUNT = "Trading and player shops need an account. Log in from the title screen.";
  const acctOf = (s) => s?.data?.username || null;
  const error = (s, text) => s?.emit("socialError", { error: text });

  // ---------------- trading ----------------
  const other = (t, sid) => (t.a === sid ? t.b : t.a);
  const sendState = (t) => {
    for (const sid of [t.a, t.b]) {
      const o = other(t, sid);
      ns.sockets.get(sid)?.emit("tradeState", { peer: o, name: nameOf(ns.sockets.get(o)), me: t.off[sid], them: t.off[o] });
    }
  };
  const closeTrade = (t, reason) => {
    trades.delete(t.a); trades.delete(t.b);
    for (const sid of [t.a, t.b]) ns.sockets.get(sid)?.emit("tradeClosed", { reason });
  };
  const busy = (s) => trades.has(s.id) || shops.has(s.id);

  on("tradeRequest", (msg) => {
    const target = ns.sockets.get(String(msg.peer));
    if (!target || target === socket || !target.data.presence) return error(socket, "That player is not here.");
    if (!acctOf(socket)) return error(socket, NEED_ACCOUNT);
    if (!acctOf(target)) return error(socket, `${nameOf(target)} is playing as a guest and cannot trade.`);
    if (target.data.channel !== socket.data.channel || !near(socket, target)) return error(socket, `Stand next to ${nameOf(target)} to trade.`);
    if (busy(socket)) return error(socket, "Finish your current trade or close your shop first.");
    if (busy(target)) return error(socket, `${nameOf(target)} is busy.`);
    (target.data.tradeAsks ||= new Map()).set(socket.id, Date.now());
    target.emit("tradeRequest", { fromPeer: socket.id, from: nameOf(socket) });
    socket.emit("socialInfo", { info: `Asked ${nameOf(target)} to trade.` });
  });
  on("tradeAccept", (msg) => {
    const from = ns.sockets.get(String(msg.peer)), at = socket.data.tradeAsks?.get(String(msg.peer));
    socket.data.tradeAsks?.delete(String(msg.peer));
    if (!from || !at || Date.now() - at > 60_000) return error(socket, "That trade request has expired.");
    if (!acctOf(socket) || !acctOf(from)) return error(socket, NEED_ACCOUNT);
    if (busy(socket) || busy(from)) return error(socket, "One of you is busy.");
    if (!near(socket, from)) return error(socket, `Stand next to ${nameOf(from)} to trade.`);
    const t = { a: from.id, b: socket.id, off: { [from.id]: blankOffer(), [socket.id]: blankOffer() }, user: { [from.id]: acctOf(from), [socket.id]: acctOf(socket) }, name: { [from.id]: nameOf(from), [socket.id]: nameOf(socket) } };
    trades.set(t.a, t); trades.set(t.b, t);
    sendState(t);
  });
  on("tradeDecline", (msg) => {
    socket.data.tradeAsks?.delete(String(msg.peer));
    ns.sockets.get(String(msg.peer))?.emit("socialInfo", { info: `${nameOf(socket)} declined to trade.` });
  });
  on("tradeOffer", (msg) => {
    const t = trades.get(socket.id);
    if (!t || t.off[socket.id].locked) return;
    const items = (Array.isArray(msg.items) ? msg.items : []).slice(0, MAX_OFFER).map(entry).filter(Boolean);
    Object.assign(t.off[socket.id], { items, gold: int(msg.gold, MAX_GOLD) });
    sendState(t);
  });
  on("tradeLock", () => { const t = trades.get(socket.id); if (!t) return; t.off[socket.id].locked = true; sendState(t); });
  // the game saves just before it sends this (with its slot); when both have pressed Trade the server moves both offers
  // between the saved heroes, all or nothing
  on("tradeConfirm", async (msg) => {
    const t = trades.get(socket.id);
    if (!t || t.busy || !t.off[t.a].locked || !t.off[t.b].locked) return;
    const slot = slotIn(msg.slot);
    if (slot < 0) return error(socket, "Please reload the game to trade.");
    t.slot = { ...(t.slot || {}), [socket.id]: slot };
    t.off[socket.id].ok = true;
    if (!(t.off[t.a].ok && t.off[t.b].ok)) { sendState(t); return; }
    t.busy = true;
    const ua = t.user[t.a], ub = t.user[t.b], na = t.slot[t.a], nb = t.slot[t.b];
    const A = t.off[t.a], B = t.off[t.b];
    if (!ua || !ub || (ua === ub && na === nb)) return closeTrade(t, "This trade cannot go ahead.");
    const notHeld = (sid) => `${t.name[sid]}'s offer is not in their saved hero yet, so the trade was cancelled. Try again in a moment.`;
    try {
      // (game v2.3.638) the save each game sent just before may still be on its way on a slow server: look again for a
      // few seconds before calling the trade off
      if (!(await takeSoon(ua, na, A.items, A.gold))) return closeTrade(t, notHeld(t.a));
      if (!(await takeSoon(ub, nb, B.items, B.gold))) { await heroGive(ua, na, A.items, A.gold); return closeTrade(t, notHeld(t.b)); }
      await heroGive(ua, na, B.items, B.gold);
      await heroGive(ub, nb, A.items, A.gold);
    } catch { return closeTrade(t, "The server could not finish the trade. Try again."); }
    trades.delete(t.a); trades.delete(t.b);
    for (const sid of [t.a, t.b]) {
      const o = other(t, sid);
      ns.sockets.get(sid)?.emit("tradeDone", { name: t.name[o], give: t.off[sid], get: t.off[o] });
    }
  });
  on("tradeCancel", () => { const t = trades.get(socket.id); if (t && !t.busy) closeTrade(t, `${nameOf(socket)} cancelled the trade.`); });

  // ---------------- player shops ----------------
  // the game saves just before it sends this: everything on sale must be in the saved hero
  on("vendOpen", async (msg) => {
    if (busy(socket)) return error(socket, "Finish your trade or close your shop first.");
    if (!acctOf(socket)) return error(socket, NEED_ACCOUNT);
    const slot = slotIn(msg.slot);
    if (slot < 0) return error(socket, "Please reload the game to open a shop.");
    const items = new Map();
    let k = 0;
    for (const it of (Array.isArray(msg.items) ? msg.items : []).slice(0, MAX_SHOP)) {
      const e = entry(it?.e), price = int(it?.price, MAX_GOLD);
      if (!e || price < 1) continue;
      const n = e.n || 1;
      delete e.n;
      items.set(++k, { k, e, n, price, stack: it.e.n !== undefined });
    }
    if (!items.size) return error(socket, "Add at least one item with a price.");
    const all = [...items.values()].map((it) => (it.stack ? { ...it.e, n: it.n } : it.e));
    if (!(await heroHolds(acctOf(socket), slot, all))) return error(socket, "Those items are not in your saved hero yet. Try again in a moment.");
    if (busy(socket)) return;
    shops.set(socket.id, { title: clean(msg.title, 30) || `${nameOf(socket)}'s shop`, items, slot, user: acctOf(socket), next: k });
    socket.emit("vendOpened", { keys: [...items.keys()] });
  });
  on("vendClose", () => { shops.delete(socket.id); socket.emit("vendClosed", { reason: "" }); });
  const listOf = (sid) => {
    const shop = shops.get(sid);
    return shop && { peer: sid, title: shop.title, seller: nameOf(ns.sockets.get(sid)),
      items: [...shop.items.values()].map((it) => ({ k: it.k, e: it.stack ? { ...it.e, n: it.n } : it.e, price: it.price })) };
  };
  // which prices this buyer has seen: if the owner changed the shop since, a buy shows the new list instead of charging
  const showList = (sid) => { socket.data.vendSeen = { sid, v: shops.get(sid)?.edited || 0 }; socket.emit("vendList", listOf(sid)); };
  on("vendView", (msg) => {
    const seller = ns.sockets.get(String(msg.peer));
    if (!seller || !shops.has(seller.id) || seller.data.channel !== socket.data.channel) return error(socket, "That shop is closed.");
    showList(seller.id);
  });
  // the owner changes an open shop: a new price, or how many are left on sale (0 takes it off)
  on("vendEdit", async (msg) => {
    const shop = shops.get(socket.id), k = int(msg.k, 1e6), it = shop?.items.get(k);
    const fail = (text) => { error(socket, text); socket.emit("vendEdited", { k, ok: false }); };
    if (!it) return fail("That item is no longer on sale.");
    if (it.busy) return fail("Someone is buying that right now. Try again in a moment.");
    const price = int(msg.price, MAX_GOLD), n = it.stack ? int(msg.n, 30000) : Math.min(1, int(msg.n, 1));
    if (n > 0 && price < 1) return fail("Set a price of at least 1 gold.");
    if (n > it.n) { // more than before: the saved hero must really have them, with everything else on sale
      it.busy = true;
      try {
        const all = [...shop.items.values()].map((x) => (x.stack ? { ...x.e, n: x === it ? n : x.n } : x.e));
        if (!(await heroHolds(shop.user, shop.slot, all))) return fail("Those items are not in your saved hero yet. Try again in a moment.");
      } finally { it.busy = false; }
      if (shops.get(socket.id) !== shop) return socket.emit("vendEdited", { k, ok: false });
    }
    if (n > 0) { it.n = n; it.price = price; } else shop.items.delete(k);
    shop.edited = (shop.edited || 0) + 1;
    socket.emit("vendEdited", { k, ok: true, n, price });
    if (!shop.items.size) { shops.delete(socket.id); socket.emit("vendClosed", { reason: "" }); }
  });
  // one more thing on sale while the shop stays open; the saved hero must have it besides everything already on sale
  on("vendAdd", async (msg) => {
    const shop = shops.get(socket.id), e = entry(msg.e), price = int(msg.price, MAX_GOLD);
    const fail = (text) => { error(socket, text); socket.emit("vendAdded", { ok: false }); };
    if (!shop) return fail("That shop is closed.");
    if (!e || price < 1) return fail("Set a price of at least 1 gold.");
    if (shop.adding) return fail("Try again in a moment.");
    if (shop.items.size >= MAX_SHOP) return fail(`A shop holds ${MAX_SHOP} things at most.`);
    const stack = e.n !== undefined, n = e.n || 1;
    shop.adding = true;
    try {
      const all = [...shop.items.values()].map((x) => (x.stack ? { ...x.e, n: x.n } : x.e));
      if (!(await heroHolds(shop.user, shop.slot, [...all, e]))) return fail("Those items are not in your saved hero yet. Try again in a moment.");
    } finally { shop.adding = false; }
    if (shops.get(socket.id) !== shop) return socket.emit("vendAdded", { ok: false });
    const k = ++shop.next, it = { ...e }; delete it.n;
    shop.items.set(k, { k, e: it, n, price, stack });
    socket.emit("vendAdded", { ok: true, k, n, price });
  });
  on("vendTitle", (msg) => { // a new name on the sign, while the shop stays open
    const shop = shops.get(socket.id), title = clean(msg.title, 30);
    if (shop && title) shop.title = title;
  });
  // the buyer pays from their saved gold, the item leaves the seller's saved hero, then each gets the other's part
  on("vendBuy", async (msg) => {
    const seller = ns.sockets.get(String(msg.peer)), shop = seller && shops.get(seller.id);
    if (!shop || seller === socket) return error(socket, "That shop is closed.");
    if (!acctOf(socket)) return error(socket, NEED_ACCOUNT);
    const slot = slotIn(msg.slot);
    if (slot < 0) return error(socket, "Please reload the game to buy from shops.");
    if (!near(socket, seller)) return error(socket, `Walk up to ${nameOf(seller)}'s shop to buy.`);
    const seen = socket.data.vendSeen;
    if (shop.edited && !(seen && seen.sid === seller.id && seen.v === shop.edited)) { showList(seller.id); return error(socket, "The seller just changed the shop. Check the price and buy again."); }
    const it = shop.items.get(int(msg.k, 1e6));
    if (!it || it.busy) return error(socket, "That item has just been sold.");
    const n = Math.max(1, Math.min(it.n, int(msg.n, 30000) || 1)), gold = it.price * n, e = it.stack ? { ...it.e, n } : it.e;
    if (acctOf(socket) === shop.user && slot === shop.slot) return error(socket, "That is your own shop.");
    it.busy = true;
    try {
      if (!(await heroTake(acctOf(socket), slot, [], gold))) return error(socket, "Not enough gold in your saved hero. Try again in a moment.");
      if (!(await heroTake(shop.user, shop.slot, [e], 0))) {
        await heroGive(acctOf(socket), slot, [], gold);
        return error(socket, `${nameOf(seller)} no longer has that item. Try again in a moment.`);
      }
      await heroGive(acctOf(socket), slot, [e], 0);
      await heroGive(shop.user, shop.slot, [], gold);
    } finally { it.busy = false; }
    if (shops.get(seller.id) !== shop) { // the shop closed while the sale was going through: the sale still stands
      seller.emit("vendSold", { k: it.k, n, gold, buyer: nameOf(socket), e, closed: true });
      socket.emit("vendBought", { e, n, gold, seller: nameOf(seller) });
      return;
    }
    it.n -= n;
    if (it.n <= 0) shop.items.delete(it.k);
    seller.emit("vendSold", { k: it.k, n, gold, buyer: nameOf(socket), e });
    socket.emit("vendBought", { e, n, gold, seller: nameOf(seller) });
    if (!shop.items.size) { shops.delete(seller.id); seller.emit("vendClosed", { reason: "Your shop sold out." }); socket.emit("vendList", null); }
    else if ((shop.edited || 0) === (seen ? seen.v : 0)) showList(seller.id);
    else socket.emit("vendList", listOf(seller.id)); // changed during this sale: the next buy asks to look again
  });

  socket.on("disconnect", () => {
    try {
      const t = trades.get(socket.id);
      if (t && !t.busy) closeTrade(t, `${nameOf(socket)} left, so the trade was cancelled.`); // a trade going through finishes
      shops.delete(socket.id);
    } catch { /* ignore */ }
  });
}

module.exports = { attachTrade };
