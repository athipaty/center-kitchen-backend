// Embervale guild war, what each player did (game v2.3.673): merit points, the stars of the war and war medals.
// Only accounts in a guild count, only while a war is on, only inside Emberkeep. The server sees the ring, the monsters
// and who hit whom itself; a knock-out and a heal are reported by the player it happened TO (who gains nothing by it)
// and checked against what the server saw. Every number is here.
const PTS = { ko: 10, koPair: 60_000, ringEvery: 3, mob: 1, warden: 30, healPct: 10, healMax: 100 };
const MEDAL = { from: 10, base: 5, per: 10, max: 30, win: 5 }; // 10 points or more: 5 medals + 1 per 10 points, 30 at most, 5 more for the winners
const FLOORS = new Set(["keep1", "keep2", "keep3"]);
const KEEP_MS = 24 * 3600_000; // an uncollected result waits a day

const results = new Map(); // "room|username" -> { at, msg }
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const clean = (t, n) => String(t ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, n);
const inKeep = (s) => { const z = s.data.presence?.z; return z === "keep" || FLOORS.has(z); };

// this player's line in war w (null: does not count)
function line(w, s) {
  const u = s.data.username, g = s.data.guild;
  if (!w || !u || !g) return null;
  if (!w.stats) w.stats = new Map();
  let x = w.stats.get(u);
  if (!x) { x = { ko: 0, ring: 0, mob: 0, warden: 0, heal: 0, healPct: 0, pairs: new Map() }; w.stats.set(u, x); }
  x.name = clean(s.data.presence?.n, 16) || "Traveller"; x.gid = g.id; x.guild = g.name; x.emblem = g.emblem;
  return x;
}
const parts = (x) => ({ ko: x.ko * PTS.ko, ring: Math.floor(x.ring / PTS.ringEvery), mob: x.mob * PTS.mob, warden: x.warden * PTS.warden, heal: Math.min(PTS.healMax, Math.floor(x.healPct / PTS.healPct)) });
const total = (x) => Object.values(parts(x)).reduce((a, b) => a + b, 0);

const ring = (w, s) => { const x = line(w, s); if (x) x.ring++; };
function pointsOf(w, s) { const x = w.stats && s.data.username && w.stats.get(s.data.username); return x ? total(x) : 0; }

// pvp.js: attacker a really hit t in the war
function noteHit(a, t) { t.data.gwHit = { user: a.data.username, id: a.id, at: Date.now() }; }

// a player says they were knocked down: the last rival who hit them gets it, once a minute for the same two
function knockout(w, ns, s) {
  const h = s.data.gwHit; s.data.gwHit = null;
  if (!w || !h || Date.now() - h.at > 6000 || s.data.presence?.z !== "keep") return;
  const a = ns.sockets.get(h.id);
  if (!a || a.data.username !== h.user || !a.data.guild || !s.data.guild || a.data.guild.id === s.data.guild.id) return;
  const x = line(w, a), v = s.data.username; if (!x || !v) return;
  if (Date.now() - (x.pairs.get(v) || 0) < PTS.koPair) return;
  x.pairs.set(v, Date.now()); x.ko++;
}

// a player says a guild mate's skill healed them for n (counted against their own full HP)
function healed(w, ns, s, msg) {
  const now = Date.now(); if (!w || now - (s.data.gwHealAt || 0) < 400) return;
  const a = ns.sockets.get(String(msg?.by || "")), pa = a?.data.presence, ps = s.data.presence;
  if (!a || a === s || !a.data.guild || a.data.guild.id !== s.data.guild?.id || !pa || !ps || pa.z !== ps.z || !inKeep(s)) return;
  if (Math.hypot(num(pa.x) - num(ps.x), num(pa.y) - num(ps.y)) > 520) return;
  const mh = Math.max(1, Math.min(60000, num(ps.mh) || 1000)), n = Math.min(mh, Math.max(0, Math.round(num(msg.n)))); if (!n) return;
  const x = line(w, a); if (!x) return;
  s.data.gwHealAt = now; x.heal += n; x.healPct += (n / mh) * 100;
}

// a monster of the tower fell: everyone who did a fair part of the damage
function monsterDown(w, sockets, zone, m, dmg) {
  if (!w || !FLOORS.has(zone) || !dmg || !dmg.size) return;
  const boss = !!m.d?.boss, need = num(m.d?.hp) * (boss ? 0.03 : 0.2);
  for (const s of sockets) {
    if (s.data.presence?.z !== zone) continue;
    const d = dmg.get(String(s.data.presence.id || s.id).slice(0, 16)); if (!(d >= need)) continue;
    const x = line(w, s); if (x) boss ? x.warden++ : x.mob++;
  }
}

function starsOf(w) {
  const all = [...(w.stats || new Map()).values()];
  const best = (k) => { const x = all.filter((p) => p[k] > 0).sort((a, b) => b[k] - a[k] || total(b) - total(a))[0]; return x ? { name: x.name, guild: x.guild, emblem: x.emblem, n: Math.round(x[k]) } : null; };
  return { ko: best("ko"), heal: best("heal"), ring: best("ring") };
}
function medalsFor(pts, won) { return pts < MEDAL.from ? 0 : Math.min(MEDAL.max, MEDAL.base + Math.floor(pts / MEDAL.per)) + (won ? MEDAL.win : 0); }

// the war is over: write down everyone's result and send it to those who are here
function finish(w, room, sockets, owner, scored) {
  const now = Date.now(); for (const [k, r] of results) if (now - r.at > KEEP_MS) results.delete(k);
  const stars = starsOf(w);
  for (const [u, x] of w.stats || []) {
    const pts = total(x); if (!pts) continue;
    const won = !!(scored && owner && x.gid === owner.guildId);
    results.set(`${room}|${u}`, { at: now, msg: { id: w.id, pts, parts: parts(x), medals: medalsFor(pts, won), won, stars, owner: scored ? owner : null } });
  }
  for (const s of sockets) give(s, room);
  return stars;
}
function give(s, room) { const r = s.data.username && results.get(`${room}|${s.data.username}`); if (r && Date.now() - r.at <= KEEP_MS) s.emit("gwResult", r.msg); }
function got(s, room, id) { const k = `${room}|${s.data.username}`, r = results.get(k); if (r && r.msg.id === id) results.delete(k); }

module.exports = { ring, pointsOf, noteHit, knockout, healed, monsterDown, finish, give, got, starsOf, medalsFor, total, PTS, MEDAL };
