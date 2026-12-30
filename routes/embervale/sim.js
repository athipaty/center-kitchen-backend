// Embervale: server-run monsters.
// One ZoneSim per (room channel, region) with players in it. It moves the monsters, decides
// their attacks, checks the hits players report, and rolls drops for everyone who helped.
// The behaviour mirrors the game's own updateMob() (js/combat.js in the game repo) and the
// maps come from world.json, exported from the game by tools/export-world.js.
const WORLD = require("./world.json");

const TILE = WORLD.tile, PR = WORLD.pr, BLOCK = WORLD.block;
const ZONES = {};
for (const [id, z] of Object.entries(WORLD.zones)) ZONES[id] = { ...z, t: Buffer.from(z.t, "base64"), tw: z.tw ? Buffer.from(z.tw, "base64") : null };
const WAR_ZONES = {}; // (game v2.3.678) a tower floor during a guild war: the walls along the middle are down
for (const [id, z] of Object.entries(ZONES)) if (z.tw) WAR_ZONES[id] = { ...z, t: z.tw };
const MOBS = WORLD.mobs;
// (game v2.3.82) elite monsters: about 1 in 30 spawns with a trait. The same table is in the game (js/elites.js);
// the trait number travels in the monster's flags (bits 7-9) so every player sees the same elite.
const ELITE = [null,
  { hp: 4, size: 1.4, spd: 0.85 },          // 1 Giant
  { hp: 2, spd: 1.6, atkIv: 1.0 },          // 2 Swift
  { hp: 3 },                                 // 3 Armored (the game cuts the damage it takes)
  { hp: 2.5, atk: 1.7 },                     // 4 Frenzied
  { hp: 2 }];                                // 5 Explosive (the game makes it blow up when it dies)
const ELITE_CHANCE = 1 / 30;
const eliteCache = new Map();
function eliteDef(type, k) {
  const key = type + ":" + k; if (eliteCache.has(key)) return eliteCache.get(key);
  const b = MOBS[type], e = ELITE[k];
  const d = { ...b, hp: Math.round(b.hp * e.hp), size: Math.round(b.size * (e.size || 1)), spd: b.spd * (e.spd || 1), atk: Math.round(b.atk * (e.atk || 1)),
    atkIv: e.atkIv || b.atkIv, drops: (b.drops || []).map(([i, c]) => [i, Math.min(0.9, c * 2.5)]), sigChance: Math.min(0.5, (b.sigChance || 0.0005) * 3), elite: k };
  eliteCache.set(key, d); return d;
}

const rnd = (a, b) => a + Math.random() * (b - a);
// (game v2.3.303) boss moves, like the players' mobility skills: each boss's job family (game js/bossjobs.js, same lists)
// gives it one: Warden leaps where you stood, Forgehand charges through you, Shade and Ranger vanish and strike from
// behind, Arcanist and Cleric blink next to you. The server moves the boss for real and sends event "j" so every game
// animates the same move; while a boss is in the air or vanished, hits on it are ignored.
const BJ_BOSS = {
  warden: ["hopperchief", "hornback", "warlord", "antlerking", "rimeheart", "woolhorn", "canyontyrant"],
  arcanist: ["frostmatron", "cinderwyrm", "ignarok", "hrimfang", "voltaris", "astrael", "mistmother"],
  ranger: ["lupealpha", "grandscarecrow", "dunetyrant", "scarabqueen", "glenkeeper", "skyclaw"],
  cleric: ["fallenpaladin", "paleregent", "orchidra", "harvestmatron"],
  shade: ["gloomking", "mirematriarch", "hollowking", "krakenmatron", "leviathan", "marshhag", "barrowqueen", "reefmatriarch"],
  forgehand: ["geodecolossus", "bramblewarden", "thornmother", "gnarlroot", "gnarledelder", "rustforeman", "ashcolossus"],
};
const BJ_LIST = ["warden", "arcanist", "ranger", "cleric", "shade", "forgehand"];
const BJ_MOVE = { warden: "leap", forgehand: "charge", shade: "vanish", ranger: "vanish", arcanist: "blink", cleric: "blink" };
const BJ_OF = {};
for (const f in BJ_BOSS) for (const id of BJ_BOSS[f]) BJ_OF[id] = f;
const bossMoveKind = (id) => {
  let f = BJ_OF[id];
  if (!f) { let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0; f = BJ_LIST[h % BJ_LIST.length]; }
  return BJ_MOVE[f] || "leap";
};
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const sface = (dx, dy) => (dx - dy < 0 ? -1 : 1);
const MAX_EVENTS = 32;
const FAR_PX = 1100; // farther than this from every player (on both axes' worst case): a resting monster rests
// (game v2.0.0) water can be waded, slowly, by players and monsters alike; lava (these regions) still cannot
const LAVA_ZONES = new Set(["crypt", "keep", "caldera", "molten1", "molten2", "molten3", "barrens"]);
const WADE_SLOW = 0.55;
// the game's clock (js/sky.js): one game day is 24 real minutes; night is game hour 20 to 5
const DAY_MS = 24 * 60 * 1000;
const isNight = (t) => { const h = ((t || Date.now()) % DAY_MS) / DAY_MS * 24; return h >= 20 || h < 5; };

// (game v2.3.667) only the weakest monster appears round the spot where new heroes start: new players died in their first
// seconds to Hoppers and Mossbugs standing there. The game has the same rule for offline play (js/combat.js EASY_START).
const EASY_START = { meadow: { x: 144, y: 400, r: 620, mob: "sproutling", near: 0.6 } };
for (const [id, E] of Object.entries(EASY_START)) {
  const Z = ZONES[id];
  if (!Z) continue;
  const inR = (i) => Math.hypot((i % Z.w + 0.5) * TILE - E.x, (((i / Z.w) | 0) + 0.5) * TILE - E.y) < E.r;
  E.in = Z.spawnTiles.filter(inR); E.out = Z.spawnTiles.filter((i) => !inR(i));
}
function spawnTile(zoneId, type) {
  const E = EASY_START[zoneId], all = ZONES[zoneId].spawnTiles;
  let l = all;
  if (E && E.in) l = type !== E.mob ? E.out : Math.random() < E.near ? E.in : all;
  if (!l.length) l = all;
  return l[Math.floor(Math.random() * l.length)];
}

const WB_PER_FOE = 0.7, WB_FOE_MAX = 10, WB_FOE_S = 60;

class ZoneSim {
  constructor(zoneId) {
    this.id = zoneId;
    this.Z = ZONES[zoneId];
    this.wade = !LAVA_ZONES.has(zoneId);
    this.now = 0;
    this.evs = [];
    this.evId = 0;
    this.mobs = [];
    // [type, count, leader]: an escort pack follows its leader (a mini-boss)
    for (const [type, n, lead] of this.Z.mobs) for (let k = 0; k < n; k++) this.mobs.push(this.spawn(type, lead ? { type, lead } : undefined));
    this.mobs.forEach((m, i) => (m.idx = i));
    this.base = this.mobs.length; // the world boss, when there is one, sits in the slot after the regular monsters
    this.wb = null;
    this.onBossDown = null;
    this.partyOf = null; // (partyId) -> party, set by the socket layer (for the party loot rule)
  }

  // #40 world bosses: one extra monster, sent separately so older game versions still sync the rest
  addBoss(type) {
    if (!MOBS[type]) return null;
    const m = this.spawn(type);
    m.world = true; m.idx = this.base; m.state = "idle";
    this.mobs[this.base] = m; this.wb = m;
    return m;
  }
  removeBoss() { if (this.wb) { this.wb.dead = true; this.wb.gone = true; this.wb = null; } this.mobs.length = this.base; }
  bossState() {
    const m = this.wb;
    if (!m) return null;
    return { t: m.type, i: m.idx, s: this.mobState(m), h: m.d.hp };
  }

  // (game v2.3.786, owner OK) a world boss's HP grows with the number of players fighting it: the exported hp is for
  // one, each more adds 70% of it, up to ten. Somebody who has not hit it for a minute stops counting. The share of HP
  // left stays the same when the count changes. Helper bots never count (see hit).
  wbScale(m) {
    if (!m || !m.world || m.dead || !m.foes) return;
    for (const [id, t] of m.foes) if (this.now - t > WB_FOE_S) m.foes.delete(id);
    const hp = Math.round(MOBS[m.type].hp * (1 + WB_PER_FOE * (clamp(m.foes.size, 1, WB_FOE_MAX) - 1)));
    if (hp === m.d.hp) return;
    m.hp = (m.hp / m.d.hp) * hp; m.d = { ...m.d, hp };
  }

  // the guild war begins or ends: another map. When the walls come back, monsters standing in one step out of it
  setWar(on) {
    this.war = !!on; if (!WAR_ZONES[this.id]) return;
    this.Z = on ? WAR_ZONES[this.id] : ZONES[this.id];
    for (const m of this.mobs) {
      if (!m || m.dead) continue; m.path = null; m.losT = 0; m.tx = m.ty = null;
      const r = Math.min((m.d.size || 12) * 0.6, 11), free = (x, y) => this.canStand(x, y, r);
      for (const [a, b] of [["x", "y"], ["sx", "sy"]]) for (let d = 0; d < 8 && !free(m[a], m[b]); d++) {
        const cx = Math.floor(m[a] / TILE), cy = Math.floor(m[b] / TILE); let best = null, bd = 1e9;
        for (let y = cy - d; y <= cy + d; y++) for (let x = cx - d; x <= cx + d; x++) { const px = (x + 0.5) * TILE, py = (y + 0.5) * TILE, q = Math.hypot(px - m[a], py - m[b]); if (q < bd && free(px, py)) { bd = q; best = [px, py]; } }
        if (best) { m[a] = best[0]; m[b] = best[1]; }
      }
    }
  }
  blocked(x, y) { const Z = this.Z; if (x < 0 || y < 0 || x >= Z.w || y >= Z.h) return true; const v = Z.t[y * Z.w + x]; return v === 3 && this.wade ? false : !!BLOCK[v]; }
  inWater(e) { const Z = this.Z, x = Math.floor(e.x / TILE), y = Math.floor(e.y / TILE); return this.wade && x >= 0 && y >= 0 && x < Z.w && y < Z.h && Z.t[y * Z.w + x] === 3; }
  canStand(x, y, r) {
    const f = Math.floor;
    return !this.blocked(f((x - r) / TILE), f((y - r) / TILE)) && !this.blocked(f((x + r) / TILE), f((y - r) / TILE)) &&
      !this.blocked(f((x - r) / TILE), f((y + r) / TILE)) && !this.blocked(f((x + r) / TILE), f((y + r) / TILE));
  }
  moveEnt(e, dx, dy, r) {
    let moved = false;
    if (this.inWater(e)) { dx *= WADE_SLOW; dy *= WADE_SLOW; }
    if (dx && this.canStand(e.x + dx, e.y, r)) { e.x += dx; moved = true; }
    if (dy && this.canStand(e.x, e.y + dy, r)) { e.y += dy; moved = true; }
    return moved;
  }

  // (game v2.0.0) chasing round trees, rocks and ponds: straight at the player while the way is open, otherwise along
  // a short A* path that is worked out again when the player moves to another tile (at most every 0.6 s)
  lineClear(x0, y0, x1, y1, r) {
    const d = Math.hypot(x1 - x0, y1 - y0), n = Math.ceil(d / 12);
    for (let k = 1; k <= n; k++) if (!this.canStand(x0 + (x1 - x0) * k / n, y0 + (y1 - y0) * k / n, r)) return false;
    return true;
  }
  findPath(sx, sy, tx, ty) {
    const Z = this.Z, W = Z.w, H = Z.h, N = W * H;
    if (sx < 0 || sy < 0 || sx >= W || sy >= H || tx < 0 || ty < 0 || tx >= W || ty >= H) return null;
    const s = sy * W + sx, goal = ty * W + tx;
    const g = new Float32Array(N).fill(1e9), from = new Int32Array(N).fill(-1), closed = new Uint8Array(N), heap = [];
    const push = (fv, i) => { heap.push([fv, i]); let k = heap.length - 1; while (k > 0) { const p = (k - 1) >> 1; if (heap[p][0] <= heap[k][0]) break; [heap[p], heap[k]] = [heap[k], heap[p]]; k = p; } };
    const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let k = 0; for (;;) { const l = 2 * k + 1, r = l + 1; let m = k; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === k) break; [heap[m], heap[k]] = [heap[k], heap[m]]; k = m; } } return top; };
    const h = (i) => { const dx = Math.abs(i % W - tx), dy = Math.abs(((i / W) | 0) - ty); return Math.max(dx, dy) + 0.414 * Math.min(dx, dy); };
    g[s] = 0; push(h(s), s); let it = 0, best = s, bh = h(s);
    while (heap.length && it++ < 2500) {
      const i = pop()[1]; if (closed[i]) continue; closed[i] = 1; if (i === goal) { best = goal; break; }
      const hi = h(i); if (hi < bh) { bh = hi; best = i; }
      const x = i % W, y = (i / W) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue; const nx = x + dx, ny = y + dy;
        if (this.blocked(nx, ny) || (dx && dy && (this.blocked(x + dx, y) || this.blocked(x, y + dy)))) continue;
        const ni = ny * W + nx; if (closed[ni]) continue; const ng = g[i] + (dx && dy ? 1.414 : 1);
        if (ng < g[ni]) { g[ni] = ng; from[ni] = i; push(ng + h(ni), ni); }
      }
    }
    // the goal, or the nearest tile to it that could be reached
    const out = []; let c = best; while (c !== s && c !== -1) { out.push({ x: (c % W + 0.5) * TILE, y: (((c / W) | 0) + 0.5) * TILE }); c = from[c]; }
    return out.reverse();
  }
  chaseStep(m, tg, s, r) {
    const now = this.now, f = Math.floor;
    if (!(m.losT > now)) { m.los = this.lineClear(m.x, m.y, tg.x, tg.y, r); m.losT = now + 0.25; }
    let gx = tg.x, gy = tg.y;
    if (!m.los) {
      const key = f(tg.x / TILE) + "," + f(tg.y / TILE);
      if (!m.path || (m.pathTo !== key || !m.path.length) && !(m.pathT > now)) { m.path = this.findPath(f(m.x / TILE), f(m.y / TILE), f(tg.x / TILE), f(tg.y / TILE)); m.pathTo = key; m.pathT = now + 0.6; }
      const P = m.path;
      if (P && P.length) {
        // cut corners: skip a waypoint once the next one can be walked to in a straight line
        while (P.length > 1 && this.lineClear(m.x, m.y, P[1].x, P[1].y, r)) P.shift();
        if (Math.hypot(P[0].x - m.x, P[0].y - m.y) < 4) P.shift();
        if (P.length) { gx = P[0].x; gy = P[0].y; }
      }
    } else m.path = null;
    const dx = gx - m.x, dy = gy - m.y, n = Math.hypot(dx, dy) || 1, st = Math.min(s, n);
    this.moveEnt(m, (dx / n) * st, (dy / n) * st, r);
    m.face = sface(tg.x - m.x, tg.y - m.y); m.moving = true;
  }

  spawn(type, m) {
    const Z = this.Z, d = MOBS[type];
    let i = spawnTile(this.id, type);
    m = m || { type };
    // an escort appears beside its living leader
    const L = m.lead && this.mobs.find((o) => o.type === m.lead && !o.dead);
    if (L) {
      const lx = Math.floor(L.x / TILE), ly = Math.floor(L.y / TILE);
      for (let k = 0; k < 20; k++) {
        const tx = lx + Math.round(rnd(-2.4, 2.4)), ty = ly + Math.round(rnd(-2.4, 2.4));
        if (tx > 0 && ty > 0 && tx < Z.w - 1 && ty < Z.h - 1 && !this.blocked(tx, ty)) { i = ty * Z.w + tx; break; }
      }
    }
    const x = (i % Z.w + 0.5) * TILE, y = (((i / Z.w) | 0) + 0.5) * TILE;
    Object.assign(m, { d, x, y, calls: 0, sx: x, sy: y, hp: d.hp, state: "idle", atkT: 0, wT: rnd(0, 3), tx: null, ty: null, face: 1,
      dead: false, slowUntil: 0, ail: null, ailUntil: 0, moving: false, slamT: this.now + 6, slamAt: 0, zoneT: this.now + 4, sigT: this.now + 6, stunUntil: 0, dmg: new Map(), pty: new Map(), respawnAt: 0 });
    m.elite = 0;
    if (!d.boss && !d.world && !m.world && Math.random() < ELITE_CHANCE) { m.elite = 1 + Math.floor(Math.random() * 5); m.d = eliteDef(type, m.elite); m.hp = m.d.hp; }
    return m;
  }

  summon(m, n) {
    const pool = this.mobs.slice(0, this.base).filter((o) => o !== m && o.d && !o.d.boss && !o.d.world && !o.lead && !o.world);
    const dead = pool.filter((o) => o.dead), idle = pool.filter((o) => !o.dead && o.state !== "chase").sort((a, b) => dist(a, m) - dist(b, m));
    const out = [];
    for (const o of [...dead, ...idle]) {
      if (out.length >= n) break;
      if (o.dead) this.spawn(o.type, o);
      for (let k = 0; k < 12; k++) {
        const a = rnd(0, 6.28), r = (m.d.size || 20) + rnd(40, 90), x = m.x + Math.cos(a) * r, y = m.y + Math.sin(a) * r;
        if (this.canStand(x, y, Math.min((o.d.size || 12) * 0.6, 11))) { o.x = o.sx = x; o.y = o.sy = y; break; }
      }
      o.state = "chase"; o.path = null; out.push(o.idx);
    }
    if (out.length) this.event("u", m, { n: out.length });
    return out;
  }

  event(k, m, extra) {
    this.evs.push({ i: ++this.evId, k, m: m.idx, ...extra });
    if (this.evs.length > MAX_EVENTS) this.evs.splice(0, this.evs.length - MAX_EVENTS);
  }

  // A player reported a hit. Only accept it if they are near the monster and the damage is believable.
  hit(player, h) {
    const m = this.mobs[Math.floor(Number(h.m))];
    if (!m || m.dead) return;
    if (m.mvGone > this.now) return; // (game v2.3.303) in the air or vanished: cannot be hit
    if (dist(player, m) > 450) return; // too far away to have hit it
    m.state = "chase";
    if (h.sl) m.slowUntil = this.now + clamp(Number(h.sl) || 0, 0, 6);
    // frozen or stunned by a skill: it cannot move or attack for a few seconds
    if (h.sk === "freeze" || h.sk === "stun") { m.ail = h.sk; m.ailUntil = this.now + clamp(Number(h.st) || 0, 0, 5); }
    // (game v2.3.79) Shadow Swap: the monster is moved to where the player stood, if it is close and walkable (bosses stay put)
    if (h.mx !== undefined && h.my !== undefined) {
      const nx = Number(h.mx), ny = Number(h.my), to = { x: nx, y: ny };
      if (Number.isFinite(nx) && Number.isFinite(ny) && !m.d.boss && !m.d.world && dist(player, to) <= 300 && dist(m, to) <= 380 &&
        this.canStand(nx, ny, Math.min(m.d.size * 0.6, 11))) {
        const x0 = Math.round(m.x), y0 = Math.round(m.y); m.x = nx; m.y = ny; m.path = null;
        this.event("b", m, { x0, y0, x1: Math.round(nx), y1: Math.round(ny) });
      }
    }
    // a reborn hero (game v0.66+) starts again at level 1 with their old gear and skills: judge them 70 levels higher;
    // a master (third-tier) calling (game v0.86+) hits harder still: 30 more
    const cap = 400 + clamp(Math.floor(Number(player.lv) || 1) + (player.rb ? 70 : 0) + (player.j3 ? 30 : 0), 1, 130) * 150;
    const dmg = clamp(Math.round(Number(h.d) || 0), 0, cap);
    if (dmg <= 0) return;
    if (m.world && !player.bot) { if (!m.foes) m.foes = new Map(); m.foes.set(player.id, this.now); this.wbScale(m); }
    m.hp -= dmg;
    // (game v2.3.800) high bosses (Lv 50+) and world bosses keep walking through hits; anything else stumbles for a moment
    if (!(m.world || m.d.world || (m.d.boss && m.d.lv >= 50))) m.stunUntil = this.now + 0.22;
    // the server's helper bots (worldbots.js) never go on the list: no drops, and never the MVP of a world boss
    if (!player.bot) {
      m.dmg.set(player.id, (m.dmg.get(player.id) || 0) + dmg);
      if (!m.pty) m.pty = new Map();
      m.pty.set(player.id, player.party || null);
    }
    if (m.hp <= 0) { this.kill(m); return; }
    // #16 pack monsters call others of their kind nearby into the fight
    if (m.d.pack && this.now >= (m.packT || 0)) {
      m.packT = this.now + 8; let n = 0;
      for (const o of this.mobs) if (o !== m && !o.dead && o.type === m.type && o.state !== "chase" && dist(o, m) < 320) { o.state = "chase"; n++; }
      if (n) this.event("y", m);
    }
  }

  kill(m) {
    m.dead = true; m.hp = 0; m.slamAt = 0;
    m.respawnAt = this.now + (m.d.respawn || rnd(20, 30)); // game v2.3.379: 20-30 s (was 9-15 s)
    // world boss: whoever dealt the most damage is the MVP and gets an extra prize
    let mvp = null, best = 0;
    if (m.world) for (const [id, d] of m.dmg) if (d > best) { best = d; mvp = id; }
    // everyone who damaged it gets their own drops, rolled here so nobody can fake them.
    // A party set to "take turns" rolls once for all its members who hit it, and that roll goes to the next in line.
    const roll = () => { const l = []; for (const [item, ch] of m.d.drops) if (Math.random() < ch) l.push(item); if (Math.random() < m.d.sigChance) l.push(m.type + "_sig"); return l; };
    const turns = new Map(); // partyId -> [player ids]
    for (const id of m.dmg.keys()) {
      const pid = m.pty && m.pty.get(id), p = pid && this.partyOf ? this.partyOf(pid) : null;
      if (p && p.loot === "turns") { if (!turns.has(pid)) turns.set(pid, []); turns.get(pid).push(id); }
    }
    const winner = new Map(); // player id -> the shared roll, for whoever's turn it is
    for (const [pid, ids] of turns) {
      const p = this.partyOf(pid); ids.sort();
      const w = ids[(p.turn || 0) % ids.length]; p.turn = (p.turn || 0) + 1;
      const l = roll();
      for (const id of ids) winner.set(id, { w, l: id === w ? l : [], n: l.length });
    }
    for (const id of m.dmg.keys()) {
      const sh = winner.get(id), l = sh ? sh.l : roll();
      const extra = sh ? { w: sh.w, n: sh.n } : {};
      if (m.world && id === mvp) { for (const [item, ch] of m.d.mvp || []) if (Math.random() < ch) l.push(item); extra.mvp = 1; }
      this.event("d", m, { t: id, l, g: Math.round(m.d.lv * rnd(1.5, 3) * (m.world ? 20 : 1)), ...extra });
    }
    const dealt = m.dmg;
    m.dmg = new Map(); m.pty = new Map();
    if (m.world) { this.wbClearAt = this.now + 8; if (this.onBossDown) this.onBossDown(m, mvp, dealt); }
  }

  tick(dt, players) {
    this.now += dt;
    if (this.wb && this.wb.dead && this.now >= this.wbClearAt) this.removeBoss(); // a fallen boss stays a moment so everyone sees it fall
    // a player whose game is in the background (switched tab or app) cannot react, so monsters leave them alone
    const targets = players.filter((p) => !p.dead && !p.away);
    // (game v2.3.128) a monster resting far from every player (more than a screen away) is only looked at every 10th
    // tick: nobody can see it wander, and running every monster of a big region 10 times a second was a large part of
    // the server's work. It wakes the moment a player comes within reach; fights, returns and respawns run every tick.
    this.tn = (this.tn || 0) + 1;
    for (const m of this.mobs) {
      if (!m.dead && m.state === "idle" && (this.tn + m.idx) % 10 && !players.some((p) => Math.abs(p.x - m.x) < FAR_PX && Math.abs(p.y - m.y) < FAR_PX)) continue;
      this.updateMob(m, dt, targets);
    }
  }

  updateMob(m, dt, T) {
    if (m.world && this.now >= (m.scT || 0)) { m.scT = this.now + 1; this.wbScale(m); }
    const d = m.d;
    // a night monster (game v1.17.1+, e.g. the Grand Scarecrow) only rises after dark
    if (m.dead) { if (!m.world && this.now >= m.respawnAt) { if (d.night && !isNight()) m.respawnAt = this.now + 20; else this.spawn(m.type, m); } return; }
    // at dawn it sinks back into the ground, unless someone is fighting it (no drops: nobody beat it)
    if (d.night && !isNight() && m.state !== "chase" && !m.dmg.size) { m.dead = true; m.hp = 0; m.slamAt = 0; m.respawnAt = this.now + 20; return; }
    // a mini-boss calls its fallen escorts back below 60% and 30% HP
    if (d.calls && m.calls < 2 && m.hp < d.hp * (m.calls ? 0.3 : 0.6)) {
      m.calls++;
      for (const o of this.mobs) if (o.lead === m.type && o.dead) { this.spawn(o.type, o); o.state = "chase"; }
      this.event("c", m);
    }
    // (game v2.3.433) a region boss summons monsters of its region when it enrages and again at 30% HP: fallen ones rise
    // beside it, then the nearest that are not fighting rush to it (2 below Lv 30, 3 below Lv 60, 4 from Lv 60)
    if (d.boss && !m.world && d.enrage) {
      if (m.sum && m.hp >= d.hp * 0.99) m.sum = 0;
      if ((m.sum || 0) < 2 && m.hp < d.hp * (m.sum ? 0.3 : d.enrage)) { m.sum = (m.sum || 0) + 1; this.summon(m, d.lv < 30 ? 2 : d.lv < 60 ? 3 : 4); }
    }
    // (game v2.3.303) mid-move: it lands (or reappears) on time and does nothing else meanwhile
    if (m.mv) { if (this.now >= m.mv.at) { m.x = m.mv.x; m.y = m.mv.y; m.mv = null; m.path = null; } else { m.moving = false; return; } }
    if (m.ailUntil > this.now) { m.moving = false; return; }
    let tg = null, dp = 1e9;
    for (const t of T) { const q = dist(m, t); if (q < dp) { dp = q; tg = t; } }
    const slow = m.slowUntil > this.now ? 0.4 : 1;
    if (m.slamAt) { if (this.now >= m.slamAt) { m.slamAt = 0; m.slamT = this.now + 7; this.event("s", m); } return; }
    if (!tg) { if (m.state === "chase") { m.state = "idle"; if (d.boss || d.world || m.world) { m.sx = m.x; m.sy = m.y; m.calmT = this.now; } } }
    else if (m.state !== "chase" && d.aggro && dp < 170) m.state = "chase";
    // (game v2.3.316, owner request) a boss never runs home to heal: it keeps after its target wherever that goes; if
    // everyone gets well away it simply stops where it is (that spot becomes its new home), and after 40 s with nobody
    // fighting it, it is back to full health right there
    const big = d.boss || d.world || m.world;
    if (big && m.state === "chase") m.calmT = this.now;
    if (big && m.state !== "chase" && m.hp < d.hp && this.now - (m.calmT || this.now) > 40) { m.hp = d.hp; m.dmg = new Map(); m.pty = new Map(); }
    if (big && m.state === "return") { m.state = "idle"; m.sx = m.x; m.sy = m.y; }
    if (m.state === "chase" && tg) {
      if (big && dp > 900) { m.state = "idle"; m.sx = m.x; m.sy = m.y; m.calmT = this.now; m.moving = false; }
      else if (!big && (Math.hypot(m.x - m.sx, m.y - m.sy) > 520 || dp > 600)) m.state = "return";
      else {
        if (d.boss && !m.world && dp > 110 && dp < 430) { if (!m.mvT) m.mvT = this.now + rnd(8, 12); else if (this.now > m.mvT && this.bossMove(m, tg)) return; }
        if (d.boss && this.now > m.slamT && dp < 160) { m.slamAt = this.now + 1.1; this.event("w", m); return; }
        // (game v1.50.1) a boss marks the ground under a player within 420 px; 1.2 s later it erupts (each game hurts its own
        // player if they are still inside), so fighting a boss from range is no longer safe. Every 7-10 s; world bosses a bigger one.
        if (d.boss && this.now > (m.zoneT || 0) && dp < 420) {
          m.zoneT = this.now + rnd(7, 10);
          this.event("z", m, { x: Math.round(tg.x), y: Math.round(tg.y), r: m.world ? 110 : 85 });
        }
        // (game v1.51.3) the boss's own signature skill every 10-14 s within 450 px: the games play it out from the spot
        // and the seed (the same circles for everyone) and each hurts only its own hero
        if (d.boss && this.now > (m.sigT || 0) && dp < 450) {
          m.sigT = this.now + rnd(10, 14);
          this.event("q", m, { x: Math.round(tg.x), y: Math.round(tg.y), s: Math.floor(Math.random() * 1e9) });
        }
        if (d.skill && this.useSkill(m, tg, dp)) return;
        const reach = d.range + d.size + PR + 4;
        m.atkT -= dt;
        if (dp <= reach) {
          m.face = sface(tg.x - m.x, tg.y - m.y); m.moving = false;
          if (m.atkT <= 0) { m.atkT = d.boss ? (d.enrage && m.hp < d.hp * d.enrage ? 0.9 : 1.3) : (d.atkIv || 1.6); this.event("a", m, { t: tg.id }); } // (game v1.86.0) an enraged boss swings faster
        } else if (!(m.stunUntil > this.now)) {
          this.chaseStep(m, tg, d.spd * slow * dt * 1.15, Math.min(d.size * 0.6, 11));
        }
      }
    }
    if (m.state === "return") {
      const dx = m.sx - m.x, dy = m.sy - m.y, n = Math.hypot(dx, dy);
      if (n < 8) { m.state = "idle"; m.hp = d.hp; m.dmg = new Map(); m.pty = new Map(); }
      else {
        const s = d.spd * 1.6 * dt;
        if (!this.moveEnt(m, (dx / n) * s, (dy / n) * s, Math.min(d.size * 0.6, 11))) { m.x = m.sx; m.y = m.sy; }
        m.hp = Math.min(d.hp, m.hp + d.hp * dt * 0.5);
      }
    }
    if (m.state === "idle") {
      m.moving = false; m.wT -= dt;
      if (m.tx !== null) {
        const dx = m.tx - m.x, dy = m.ty - m.y, n = Math.hypot(dx, dy);
        if (n < 3) m.tx = null;
        else {
          const s = d.spd * 0.45 * slow * dt;
          if (!this.moveEnt(m, (dx / n) * Math.min(s, n), (dy / n) * Math.min(s, n), Math.min(d.size * 0.6, 11))) m.tx = null;
          m.face = sface(dx, dy); m.moving = true;
        }
      }
      if (m.wT <= 0) {
        m.wT = rnd(2, 5);
        if (Math.hypot(m.x - m.sx, m.y - m.sy) > 150) { m.tx = m.sx; m.ty = m.sy; }
        else { m.tx = m.x + rnd(-80, 80); m.ty = m.y + rnd(-80, 80); }
      }
    }
  }

  // #15 monster skills: heal (self and kin below half HP), blink (next to a target that keeps its distance), bolt (ranged magic)
  // (game v2.3.303) a boss move: works out where the boss ends up, moves it there when the move lands, and tells the games
  bossMove(m, tg) {
    m.mvT = this.now + rnd(11, 16);
    const k = bossMoveKind(m.type), r = Math.min(m.d.size * 0.6, 11), x0 = Math.round(m.x), y0 = Math.round(m.y);
    const dx = tg.x - m.x, dy = tg.y - m.y, dd = Math.hypot(dx, dy) || 1;
    let x1, y1, t, w = 0;
    if (k === "leap") { x1 = tg.x; y1 = tg.y; t = 1.1; }
    else if (k === "charge") {
      const L = Math.min(dd + 120, 420); let s = 0;
      for (let q = 12; q <= L; q += 12) { if (!this.canStand(m.x + dx / dd * q, m.y + dy / dd * q, r)) break; s = q; }
      if (s < 60) return false;
      x1 = m.x + dx / dd * s; y1 = m.y + dy / dd * s; w = 0.7; t = 0.55;
    } else if (k === "vanish") { const q = m.d.size + PR + 30; x1 = tg.x + dx / dd * q; y1 = tg.y + dy / dd * q; t = 1.6; }
    else { const a = rnd(0, 6.28), q = m.d.size + PR + 40; x1 = tg.x + Math.cos(a) * q; y1 = tg.y + Math.sin(a) * q; t = 0.6; }
    if (!this.canStand(x1, y1, r)) {
      let ok = false;
      for (let i = 0; i < 8 && !ok; i++) { const a = i * 0.785, q = m.d.size + PR + 30; x1 = tg.x + Math.cos(a) * q; y1 = tg.y + Math.sin(a) * q; ok = this.canStand(x1, y1, r); }
      if (!ok) return false;
    }
    x1 = Math.round(x1); y1 = Math.round(y1);
    m.mv = { x: x1, y: y1, at: this.now + w + t }; m.moving = false;
    m.mvGone = k === "vanish" || k === "leap" ? this.now + w + t : 0;
    this.event("j", m, { mk: k[0], x0, y0, x1, y1, t, w });
    return true;
  }

  useSkill(m, tg, dp) {
    const d = m.d;
    if (!m.skT) m.skT = this.now + rnd(3, 6);
    if (this.now < m.skT) return false;
    if (d.skill === "heal" && m.hp < d.hp * 0.5) {
      m.skT = this.now + 12; m.hp = Math.min(d.hp, m.hp + d.hp * 0.25);
      for (const o of this.mobs) if (o !== m && !o.dead && o.type === m.type && dist(o, m) < 200) o.hp = Math.min(o.d.hp, o.hp + o.d.hp * 0.15);
      this.event("h", m); return true;
    }
    const reach = d.range + d.size + PR + 4;
    if (d.skill === "blink" && dp > reach + 40 && dp < 320) {
      m.skT = this.now + 9;
      for (let k = 0; k < 8; k++) {
        const a = rnd(0, 6.28), x = tg.x + Math.cos(a) * (reach - 6), y = tg.y + Math.sin(a) * (reach - 6);
        if (this.canStand(x, y, Math.min(d.size * 0.6, 11))) { const x0 = Math.round(m.x), y0 = Math.round(m.y); m.x = x; m.y = y; this.event("b", m, { x0, y0, x1: Math.round(x), y1: Math.round(y) }); return true; }
      }
      return false;
    }
    if (d.skill === "bolt" && dp > reach && dp < 240) { m.skT = this.now + 6; m.face = sface(tg.x - m.x, tg.y - m.y); this.event("p", m, { t: tg.id }); return true; }
    return false;
  }

  // Same compact format the game already uses between players: [x, y, hp per mille, flags].
  snapshot() { return this.mobs.slice(0, this.base).map((m) => this.mobState(m)); }
  mobState(m) {
    return [Math.round(m.x), Math.round(m.y), m.dead ? 0 : Math.round(clamp(m.hp / m.d.hp, 0, 1) * 1000),
      (m.dead ? 1 : 0) | (m.moving ? 2 : 0) | (m.face < 0 ? 4 : 0) | (m.state === "chase" ? 8 : 0) | (m.slowUntil > this.now ? 16 : 0) |
      (m.ailUntil > this.now ? (m.ail === "freeze" ? 32 : 64) : 0) | ((m.elite || 0) << 7)];
  }
}

const hasSim = (zoneId) => !!ZONES[zoneId] && !ZONES[zoneId].safe;

const WORLD_BOSSES = Object.keys(MOBS).filter((id) => MOBS[id].world && ZONES[MOBS[id].world]);

module.exports = { ZoneSim, hasSim, WORLD_VERSION: WORLD.version, WORLD_BOSSES, MOBS, isNight };
