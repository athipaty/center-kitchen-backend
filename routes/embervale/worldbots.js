// World bots (game v2.3.309, owner request): a few helper heroes that hunt in the fields so new players find the world
// busy. Their names are plain hero names (owner request: no "(bot)" tag); the game still lists them as helper bots in
// the online list, and the server leaves them out of its own player count (the owner's alerts). They never chat, trade, party or take invites.
//
// They run inside this server as ordinary socket.io clients of /embervale, so they go through the same join and
// presence path as a real game (the server's monsters fight them back). Turned on with environment variables:
//   EMBER_BOTS=12                          how many
//   EMBER_BOTS_UNTIL=2026-12-11T12:00:00Z  when they stop (a restart before then brings them back, after it does not)
// Courtesy rules: a bot leaves a monster alone when a real player is within 260 px of it, never touches bosses or
// the world boss, and only fights about half of the time (the rest it walks, rests or waves).
const ZONE_PLAN = [
  // [region, level range] — most where new heroes start (Greenmoss Meadow), the rest a little further out
  // each within the field's own level range (js/data.js lvl), as a hero who belongs there would be
  ["meadow", 3, 8], ["meadow", 4, 9], ["meadow", 5, 10], ["meadow", 6, 11],
  ["woods", 11, 18], ["woods", 12, 20], ["farms", 9, 18], ["coast", 68, 80],
  ["fen", 56, 70], ["dunes", 21, 32], ["frost", 43, 55], ["heights", 6, 15],
];
// the fields by the levels they suit (game js/data.js lvl): a hero on its own moves on to the next one as it outgrows its field
const FIELDS = [["meadow", 1, 10], ["heights", 6, 15], ["farms", 9, 18], ["woods", 11, 20], ["dunes", 21, 32], ["frost", 43, 55], ["fen", 56, 70], ["coast", 68, 80]];
const NAMES = ["Kiran", "น้ำผึ้ง", "Elio", "Baitoey", "ข้าวฟ่าง", "Remy", "Tonnam", "พลอยใส", "Nora", "Pim", "Caleb", "ส้มจี๊ด", "Isla", "Gun", "ดาวเหนือ", "Milo"]; // English and Thai, like the players (new set Dec 29, owner request)
const CLS = [["novice", "club"], ["warden", "sword"], ["arcanist", "wand"], ["ranger", "bow"], ["cleric", "mace"]];
const HATS = [null, "strawhat", "ribbon", "sprout", "scarecrowhat", "thorncrown"];
// each class swings at its own pace (ms); damage scales with it, so every class finishes a monster in about the same time
const SWING = { novice: 950, warden: 1000, arcanist: 1500, ranger: 750, cleric: 1100 };
// a class skill now and then, as players use theirs (game js/data.js SKILLS); novices only swing
const UPGRADE = { sword: "bastion", wand: "rod", bow: "longbow", mace: "solmace" };
const SKILL = { warden: "cleave", arcanist: "emberbolt", ranger: "twinshot", cleric: "smite" };
// a buff (or a burst round them) as a fight starts, now and then
const OPENER = { warden: "ironwill", arcanist: "frostnova", ranger: "hawkeye", cleric: "blessing" };
// the wardrobe (game js/wardrobe.js WARD_DYES, wardCode "dye|cape|hat|aura"): many players dye their clothes, the
// keener ones add a cape, the high levels an aura; the gold-leaf colours only on heroes rich enough for them
const DYES = ["crimson", "ember", "gold", "moss", "jade", "teal", "sky", "royal", "violet", "plum", "rose", "sand", "snow", "shadow"], DYES_RICH = ["gilded", "obsidian", "pearl"];
function wardFor(lv) {
  if (Math.random() < 0.4) return "";
  const c = () => (lv >= 60 && Math.random() < 0.25 ? pick(DYES_RICH) : pick(DYES));
  const dye = c(), cape = lv >= 15 && Math.random() < 0.55 ? (Math.random() < 0.5 ? dye : c()) : "", aura = lv >= 40 && Math.random() < 0.3 ? c() : "";
  return `${dye}|${cape}||${aura}`;
}
const EMOTES = ["heart", "smile", "note", "thx", "star", "zzz"];
// the game's refine odds (js/data.js REFINE_CHANCE at Brannoc up to +7; js/royal.js ROYAL_REFINE at Garrow in the capital)
const REFINE_CHANCE = [0, 1, 1, 1, 1, 0.9, 0.75, 0.55, 0.4, 0.25, 0.15], ROYAL_REFINE = [0, 1, 1, 1, 1, 0.95, 0.8, 0.6, 0.45, 0.3, 0.2];
// parties (owner request): a trio in the meadow (0 leads 1 and 2) and a pair in
// the woods (4 leads 5); followers keep near their leader, fight what it fights and go to town when it does
const LEADS = { 1: 0, 2: 0, 5: 4 };
// (owner request, Dec 20) helpers level up for real: each monster a helper finishes gives it that monster's EXP (the game's own
// numbers, botexp.json, dumped from the game's MOBS after its balance pass), and a level takes the game's expNeed(lv)
let BOT_EXP = {}; try { BOT_EXP = require("./botexp.json"); } catch { BOT_EXP = {}; }
const expNeed = (lv) => Math.floor(20 * Math.pow(lv, 1.9) + 20); // game js/data.js
const BOT_IDS = new Set(); // socket ids of the bots' connections (the same id on both ends in socket.io v4)
const rnd = (a, b) => a + Math.random() * (b - a);
const pick = (a) => a[Math.floor(Math.random() * a.length)];

let started = false;
function startWorldBots(port) {
  const n = Math.min(40, Math.floor(Number(process.env.EMBER_BOTS) || 0));
  const until = Date.parse(process.env.EMBER_BOTS_UNTIL || "");
  if (started || !(n > 0) || !(until > Date.now())) return null;
  started = true;
  let io, ZoneSim, hasSim;
  try { ({ io } = require("socket.io-client")); ({ ZoneSim, hasSim } = require("./sim")); } catch (e) { console.log("world bots: not started:", e.message); return null; }
  const url = `http://127.0.0.1:${port}/embervale`;
  const bots = [];
  const team = new Map(); // bot number -> its state, so a follower can see what its leader is doing
  const ground = new Map(); // region -> a ZoneSim used only for "can a hero stand here" and its spawn spots
  // Hearthvale (game v2.3.311 layout, tools: dumped from the game): its walls, the shop keepers, Tobin's waystation, and
  // where a Hearth Scroll or Tobin's fare puts a hero (town.json; the town has no monsters so world.json leaves it out)
  let TOWN = null, TG = null;
  try { TOWN = require("./town.json"); TG = Object.assign(Object.create(ZoneSim.prototype), { id: "town", Z: { w: TOWN.w, h: TOWN.h, t: Buffer.from(TOWN.t, "base64") }, wade: true }); } catch { TOWN = null; }
  // Aurelmark, the capital west of Hearthvale through the west gate (capital.json, dumped from the game like town.json)
  let CAP = null, CG = null;
  try { CAP = require("./capital.json"); CG = Object.assign(Object.create(ZoneSim.prototype), { id: "capital", Z: { w: CAP.w, h: CAP.h, t: Buffer.from(CAP.t, "base64") }, wade: true }); } catch { CAP = null; }
  const groundOf = (z) => { if (!ground.has(z)) ground.set(z, hasSim(z) ? new ZoneSim(z) : null); return ground.get(z); };
  console.log(`world bots: ${n} until ${new Date(until).toISOString()}`);
  for (let k = 0; k < n; k++) setTimeout(() => { if (Date.now() < until) bots.push(makeBot(k)); }, 4000 + k * 2500);
  const stop = () => { for (const b of bots) b.stop(); bots.length = 0; BOT_IDS.clear(); console.log("world bots: stopped"); };
  setTimeout(stop, Math.min(until - Date.now(), 2 ** 31 - 1)).unref?.();

  function makeBot(k) {
    let [zone, lo, hi] = ZONE_PLAN[k % ZONE_PLAN.length];
    if (!groundOf(zone)) zone = "meadow";
    let home = zone, HG = groundOf(zone);
    let [cls, weapon] = CLS[k % CLS.length];
    let G = HG; // the ground the bot is on now: its field, or Hearthvale while it sells its loot
    const name = NAMES[k % NAMES.length];
    const me = { lv: Math.floor(rnd(lo, hi)), x: 0, y: 0, tx: 0, ty: 0, mode: "rest", until: 0, mobs: null, tgt: -1, hx: [], hi: 0, em: null, ei: 0, hp: 100, keen: rnd(0.3, 0.7), capP: rnd(0.25, 0.6), roam: rnd(0.15, 0.35), bag: rnd(0, 30), cap: rnd(55, 90), todo: null, greet: new Map(), pals: new Map(), sc: [], sci: 0,
      look: [Math.floor(rnd(0, 16)), Math.floor(rnd(0, 16)), Math.floor(rnd(0, 12)), Math.floor(rnd(0, 10))],
      wd: "", ar: "tunic", h: "sigilcrown", face: 1, // (game v2.3.486, owner request) every helper wears the launch-gift Sigilheart Crown
      humans: new Map(), pg: Math.floor(rnd(30, 80)) };
    me.k = k; me.lead = LEADS[k] ?? -1; team.set(k, me);
    me.wd = wardFor(me.lv);
    me.exp = Math.floor(rnd(0, 0.8) * expNeed(me.lv)); // part way through its level, as a player logging in would be
    // play sessions, as people play: on for 40–140 minutes, then away for a few (party members come and go with their leader)
    me.replyT = new Map(); me.off = false; me.bye = 0; me.sessEnd = Date.now() + rnd(10, 140) * 60000;
    me.wr = me.lv < 15 ? Math.floor(rnd(0, 3)) : me.lv < 40 ? Math.floor(rnd(2, 6)) : Math.floor(rnd(4, 8)); me.rf = null; me.rfi = 0; me.rfLeft = 0;
    me.autoP = me.lead < 0 && !Object.values(LEADS).includes(k) && Math.random() < 0.55; me.autoT = Date.now() + rnd(20000, 300000); me.patience = rnd(15000, 40000);
    { const L = team.get(me.lead); if (L) me.lv = Math.max(lo, Math.min(hi + 2, L.lv + Math.round(rnd(-2, 2)))); else me.lead = -1; } // a party of about the same level
    // job and gear that fit the level, as a player's would: a job from Lv 10, the better shop weapons from Lv 25, armour by level
    if (cls === "novice" && me.lv >= 10) [cls, weapon] = pick(CLS.slice(1)); else if (me.lv < 10) [cls, weapon] = CLS[0];
    if (me.lv >= 25) weapon = UPGRADE[weapon] || weapon; else if (weapon === "club" && me.lv >= 6) weapon = "spiked";
    me.ar = me.lv >= 32 ? "plate" : me.lv >= 20 ? "scale" : me.lv >= 8 ? (cls === "arcanist" || cls === "cleric" ? "robe" : "vest") : "tunic";
    // a mount, as many players own one by then (game js/mount.js): Meadow Hopper from Lv 10, Grey Lupe from Lv 25
    me.mount = me.lv >= 25 && Math.random() < 0.6 ? "greylupe" : me.lv >= 10 && Math.random() < 0.6 ? "hopper" : null;
    if (me.lead >= 0 && team.get(me.lead).mount && me.lv >= 10) me.mount = team.get(me.lead).mount; // keeps up with a riding leader
    // (game v2.3.576) a companion pet, as many players keep one: tamed in the fields it has hunted, a pet's name of its own
    // (or none), a pet level from fighting together; it shows a sleepy face while the hero rests or is away, and now and
    // then, standing about, the hero has it do a trick (Sit, Spin, Jump) as players do to show it off
    if (me.lv >= 5 && Math.random() < 0.45) {
      const kinds = ["sproutling", "hopper", "mossbug"].concat(me.lv >= 12 ? ["thornling", "greylupe", "mushcap"] : [], me.lv >= 22 ? ["cavebat", "scarab", "frostwisp"] : []);
      me.pet = { k: pick(kinds), n: Math.random() < 0.6 ? pick(["Mochi", "Pip", "Biscuit", "Nugget", "Bean", "Pudding", "Sprout", "Momo", "Tofu", "Kiko", "Bun", "Pebble", "Noodle", "Taro"]) : "",
        lv: Math.max(1, Math.min(10, 1 + Math.floor(me.lv / 6) + Math.round(rnd(-1, 1)))), ts: 0, tr: null, trT: 0 };
    }
    const MOUNT_SPEED = { hopper: 0.3, greylupe: 0.5 };
    const speed = () => 150 * (me.riding ? 1 + MOUNT_SPEED[me.riding] : 1);
    const petNow = (now, moving) => { const p = me.pet; if (!p || me.off) return null;
      if (!moving && me.mode === "idle" && now > p.trT && Math.random() < 0.04) { p.tr = pick(["sit", "spin", "jump"]); p.ts++; p.trT = now + rnd(40000, 120000); } // a trick now and then
      if (now > (p.moodT || 0)) { p.moodT = now + rnd(45000, 120000); p.glad = Math.random() < 0.35; } // a delighted spell now and then
      const md = me.mode === "rest" || me.mode === "afk" ? "sleepy" : p.glad ? "happy" : "";
      return { pt: { k: p.k, n: p.n, lv: p.lv, ...(md ? { md } : {}), ...(p.ts ? { tr: p.tr, ts: p.ts } : {}) } }; };
    const spot = () => { const t = pick(HG.Z.spawnTiles); const T = 32; return { x: (t % HG.Z.w + 0.5) * T, y: (Math.floor(t / HG.Z.w) + 0.5) * T }; };
    ({ x: me.x, y: me.y } = spot());
    const s = io(url, { transports: ["websocket"], reconnection: true, reconnectionDelay: 5000 });
    let timer = null, gone = false, offT = null;
    s.on("connect", () => { BOT_IDS.add(s.id); s.emit("join", { room: "world", pb: 1 }); });
    s.on("disconnect", () => { clearTimeout(timer); timer = null; });
    s.on("joined", () => { clearTimeout(timer); tick(); });
    const peer = (m) => { const p = m && m.presence; if (!p) return;
      if (BOT_IDS.has(m.peer)) { if (p.z === zone && Number.isInteger(p.tg)) me.pals.set(m.peer, { x: +p.x || 0, y: +p.y || 0, tg: p.tg, t: Date.now() }); else me.pals.delete(m.peer); return; } if (p.z === zone) {
        // a real player's emote (game js/net.js doEmote: em {i, k, t}): a new one near a bot may get an answer
        const o = me.humans.get(m.peer), e = p.em && typeof p.em.k === "string" ? p.em : null;
        me.humans.set(m.peer, { x: +p.x || 0, y: +p.y || 0, t: Date.now(), ei: e ? e.i : o && o.ei, mv: !!p.mv });
        if (e && o && e.i !== o.ei && Date.now() - (+e.t || 0) < 8000) onHumanEmote(m.peer, e.k, +p.x || 0, +p.y || 0);
      } else me.humans.delete(m.peer); };
    // answering a real player's emote the way people do: a wave back for a wave, a heart for a heart, a gg for a gg
    const REPLY = { hi: ["hi", "smile"], heart: ["heart", "smile"], gg: ["gg", "thx"], thx: ["smile", "heart", "ok"], wow: ["star", "lol"], lol: ["lol", "smile"],
      party: ["party", "star"], cry: ["heart"], sry: ["ok", "smile"], star: ["thx", "smile"], smile: ["smile", "heart"], ok: ["ok", "smile"], flower: ["heart", "thx"], cool: ["ok", "cool"], sos: null, angry: null, no: null };
    const faceTo = (x, y) => { const fx = x - me.x - (y - me.y); if (Math.abs(fx) > 8) me.face = fx < 0 ? -1 : 1; }; // the game's slanted facing rule
    function onHumanEmote(id, k, x, y) {
      if (me.off || me.mode === "afk" || Math.hypot(x - me.x, y - me.y) > 220) return;
      const now = Date.now(); if ((me.replyT.get(id) || 0) > now) return;
      const opts = REPLY[k] === undefined ? ["smile", "hi", "note"] : REPLY[k]; if (!opts) return;
      if (Math.random() > (me.auto ? 0.45 : 0.75)) return; // busy auto-hunting: answers less often
      me.replyT.set(id, now + 20000);
      setTimeout(() => { if (me.off || gone) return; faceTo(x, y); me.em = { k: pick(opts), i: ++me.ei, t: Date.now() }; }, rnd(700, 2400));
    }
    s.on("peer", peer);
    s.on("peers", (b) => { if (b && Array.isArray(b.p)) for (const m of b.p) peer(m); });
    s.on("left", (m) => m && me.humans.delete(m.peer));
    s.on("mobs", (m) => { if (!m || m.z !== zone) return; me.wb = m.wb && Number.isInteger(m.wb.i) && Array.isArray(m.wb.s) ? m.wb : null; if (Array.isArray(m.mb)) me.mobs = m.mb; else if (Array.isArray(m.md) && me.mobs) {
      for (const [i, ...st] of m.md) me.mobs[i] = st;
      if (Array.isArray(m.mm)) for (let k = 0; k + 2 < m.mm.length; k += 3) { const o = me.mobs[m.mm[k]]; if (o) me.mobs[m.mm[k]] = [o[0] + m.mm[k + 1], o[1] + m.mm[k + 2], ...o.slice(2)]; }
    } });
    const nearHuman = (x, y, r = 260) => { const now = Date.now(); for (const [id, h] of me.humans) { if (now - h.t > 20000) { me.humans.delete(id); continue; } if (Math.hypot(h.x - x, h.y - y) < r) return true; } return false; };
    const mob = (i) => (me.wb && i === me.wb.i ? me.wb.s : me.mobs && me.mobs[i]); // [x, y, hp per mille, flags]
    const isBoss = (i) => (me.wb && i === me.wb.i) || !!(G.mobs && G.mobs[i] && G.mobs[i].d?.boss);
    const okMob = (i) => {
      if ((skip.get(i) || 0) > Date.now()) return false;
      const m = mob(i); if (!m || (m[3] & 1)) return false;
      // the world boss: only to help real players who are fighting it (bot hits never count for its MVP or drops)
      if (me.wb && i === me.wb.i) return nearHuman(m[0], m[1], 450);
      const g = G.mobs && G.mobs[i]; if (!g || i >= G.base || g.d?.mini || g.lead) return false; // never an escort
      if (g.d?.boss) return me.lv >= g.d.lv - 15 && !nearHuman(m[0], m[1], 600); // a field boss: only with no real player near
      return !nearHuman(m[0], m[1]);
    };
    function choose() {
      const r = Math.random(), now = Date.now();
      me.tgt = -1; me.cs = null; me.riding = null; me.kite = null; path = null; lastProg = now; lastD = 1e9;
      const L = me.lead >= 0 ? team.get(me.lead) : null;
      if (L && zone !== "town") { // in a party: stay with the leader and do what it does
        if (L.zone === "town" && now - (me.townAt || 0) > 90000) { me.mode = "scroll"; me.until = now + rnd(1500, 3000); return; }
        if (L.zone === zone) {
          if (L.mode === "hunt" && L.tgt >= 0 && okMob(L.tgt)) { me.mode = "hunt"; me.tgt = L.tgt; me.until = now + rnd(3000, 6000); return; }
          if (Math.hypot(L.x - me.x, L.y - me.y) > 100) { me.mode = "follow"; me.riding = L.riding && me.mount ? me.mount : null; me.until = now + rnd(2000, 3500); return; }
          if (L.mode === "rest" || L.mode === "afk") { me.mode = "rest"; me.until = now + rnd(3000, 7000); return; }
          me.mode = "idle"; me.until = now + rnd(700, 1500); return;
        }
      }
      if (TOWN && me.jobDue && zone !== "town" && zone !== "capital" && !L) { me.mode = "scroll"; me.until = now + rnd(1500, 3000); return; } // Lv 10: off to take a job
      if (TOWN && me.bag >= me.cap) { me.mode = "scroll"; me.until = now + rnd(1200, 2200); return; } // too heavy: home to sell
      // an "auto player": about half the heroes on their own switch the game's auto-hunt on for long spells, then play by
      // hand for a while. Stay here camps one spot (monsters within AUTOSTAY_R 260 px of it, back to it to wait for
      // respawns); Roam always takes the nearest monster. No wandering and no emotes while it runs.
      if (me.autoP && zone !== "town" && zone !== "capital" && now > (me.autoT || 0)) {
        if (me.auto) { me.auto = null; me.autoT = now + rnd(240000, 720000); }
        else { me.auto = Math.random() < 0.65 ? "stay" : "roam"; me.at = { x: me.x, y: me.y, z: zone }; me.autoT = now + rnd(480000, 1500000); }
      }
      if (me.auto && me.at.z !== zone) me.at = { x: me.x, y: me.y, z: zone }; // after a town trip: a new spot
      if (me.auto && me.hp >= 72 && me.mobs) {
        let best = -1, bd = me.auto === "stay" ? 260 : 1400;
        for (let i = 0; i < me.mobs.length; i++) if (okMob(i) && !isBoss(i)) {
          const m = me.mobs[i], d = me.auto === "stay" ? Math.hypot(m[0] - me.at.x, m[1] - me.at.y) : Math.hypot(m[0] - me.x, m[1] - me.y);
          if (d < bd) { bd = d; best = i; }
        }
        if (best >= 0) { me.mode = "hunt"; me.tgt = best; me.until = now + rnd(20000, 45000); me.atWait = 0; return; }
        // nothing comes back to this spot for a while: the player picks a new one near the closest monster
        if (me.auto === "stay" && now - (me.atWait || (me.atWait = now)) > me.patience) {
          let nd = 1400, ni = -1;
          for (let i = 0; i < me.mobs.length; i++) if (okMob(i) && !isBoss(i)) { const d = Math.hypot(me.mobs[i][0] - me.x, me.mobs[i][1] - me.y); if (d < nd) { nd = d; ni = i; } }
          if (ni >= 0) { me.at = { x: me.mobs[ni][0], y: me.mobs[ni][1], z: zone }; me.atWait = 0; }
        }
        if (me.auto === "stay" && Math.hypot(me.at.x - me.x, me.at.y - me.y) > 40) { me.mode = "walk"; me.tx = me.at.x; me.ty = me.at.y; me.via = null; me.pauseT = 0; me.until = now + 20000; return; }
        if (me.auto === "stay") { me.mode = "idle"; me.until = now + rnd(900, 1600); return; } // waiting for a respawn
      }
      if (!me.auto && now > (me.afkNext || (me.afkNext = now + rnd(360000, 1200000)))) { me.afkNext = now + rnd(600000, 1500000); // now and then away from the keyboard for a bit (another app, a drink): standing, marked away like a hidden tab
        me.mode = "afk"; me.until = now + rnd(30000, 90000); if (Math.random() < 0.4) me.em = { k: "zzz", i: ++me.ei, t: now }; return;
      }
      if (me.hp < 72) { me.mode = "rest"; me.until = now + rnd(9000, 16000); return; } // sit down to heal, as players do
      // a world boss that real players are fighting not far off: go and help
      if (me.wb && okMob(me.wb.i) && Math.hypot(me.wb.s[0] - me.x, me.wb.s[1] - me.y) < 1600 && Math.random() < 0.7) { me.mode = "hunt"; me.tgt = me.wb.i; me.until = now + 120000; return; }
      // the field's boss, now and then, when no real player is near it (other helpers nearby come and join in)
      if (me.mobs && Math.random() < (Object.values(LEADS).includes(k) ? 0.35 : 0.12)) for (let i = 0; i < me.mobs.length; i++)
        if (isBoss(i) && okMob(i) && Math.hypot(me.mobs[i][0] - me.x, me.mobs[i][1] - me.y) < 1400) { me.mode = "hunt"; me.tgt = i; me.until = now + 120000; return; }
      if ((r < me.keen || me.chain) && me.mobs) { // hunt: one of the few nearest monsters no real player is fighting
        me.chain = false;
        const near = [];
        for (let i = 0; i < me.mobs.length; i++) if (okMob(i) && !isBoss(i)) { const d = Math.hypot(me.mobs[i][0] - me.x, me.mobs[i][1] - me.y); if (d < 900) near.push([d, i]); }
        near.sort((a, b) => a[0] - b[0]);
        // now and then help another helper nearby with its fight, as friends hunting together do (never a real player's)
        let help = -1;
        for (const [, q] of me.pals) if (Date.now() - q.t < 3000 && okMob(q.tg) && (isBoss(q.tg) ? Math.hypot(q.x - me.x, q.y - me.y) < 900 && Math.random() < 0.8 : Math.hypot(q.x - me.x, q.y - me.y) < 350 && Math.random() < 0.25)) { help = q.tg; break; } // a boss fight draws helpers in
        const best = help >= 0 ? help : near.length ? near[Math.random() < 0.55 ? 0 : Math.floor(Math.random() * Math.min(3, near.length))][1] : -1;
        if (best >= 0 && OPENER[cls] && Math.random() < 0.18) { me.sc.push({ i: ++me.sci, k: OPENER[cls] }); if (me.sc.length > 6) me.sc.shift(); }
        if (best >= 0) { me.mode = "hunt"; me.tgt = best; me.until = now + (isBoss(best) ? 120000 : rnd(20000, 45000)); return; }
      }
      if (r < me.keen + me.roam) { // walk somewhere, by a bent route through a point off to one side (players rarely walk a ruler-straight line)
        const p = spot(); me.mode = "walk"; me.tx = p.x; me.ty = p.y; me.until = now + 40000;
        const mx = (me.x + p.x) / 2, my = (me.y + p.y) / 2, L = Math.hypot(p.x - me.x, p.y - me.y), o = rnd(-0.3, 0.3) * L;
        const wx = mx - (p.y - me.y) / (L || 1) * o, wy = my + (p.x - me.x) / (L || 1) * o;
        me.via = L > 200 && G.canStand(wx, wy, 10) ? { x: wx, y: wy } : null; me.pauseT = 0;
        if (me.mount && L > 450 && Math.random() < 0.8) me.riding = me.mount; // a long way: hop on
        return;
      }
      me.mode = "rest"; me.until = now + rnd(8000, 20000);
      if (Math.random() < 0.5) { me.em = { k: pick(EMOTES), i: ++me.ei, t: Date.now() }; }
    }
    // walk toward (tx, ty) at a hero's pace: straight while the way is open, otherwise along the server's own A* path
    // round trees, rocks and ponds (worked out again when the goal moves to another tile, at most every 0.8 s)
    let path = null, pathKey = -1, pathT = 0, lastProg = Date.now(), lastD = 1e9;
    function step(dt, tx, ty, stopAt) {
      const d0 = Math.hypot(tx - me.x, ty - me.y);
      if (d0 <= stopAt) { path = null; lastProg = Date.now(); lastD = 1e9; return false; }
      if (d0 < lastD - 4) { lastD = d0; lastProg = Date.now(); }
      let gx = tx, gy = ty;
      if (!G.lineClear(me.x, me.y, tx, ty, 10)) {
        const T = 32, key = Math.floor(ty / T) * G.Z.w + Math.floor(tx / T), now = Date.now();
        if (!path || (key !== pathKey && now > pathT)) { path = G.findPath(Math.floor(me.x / T), Math.floor(me.y / T), Math.floor(tx / T), Math.floor(ty / T)) || []; pathKey = key; pathT = now + 800; }
        while (path.length && Math.hypot(path[0].x - me.x, path[0].y - me.y) < 10) path.shift();
        // head for the furthest corner in plain sight, so the walk is a few straight legs and not a tile-by-tile zigzag
        let k = 0; for (let j = Math.min(path.length - 1, 8); j > 0; j--) if (G.lineClear(me.x, me.y, path[j].x, path[j].y, 10)) { k = j; break; }
        if (k) path.splice(0, k);
        if (path.length) { gx = path[0].x; gy = path[0].y; }
      } else path = null;
      const dx = gx - me.x, dy = gy - me.y, d = Math.hypot(dx, dy) || 1;
      // the point the game should draw this hero walking to: the next corner of the path, or where it will stop short
      // of the goal (an overshooting guess makes the game walk the hero past it and back, which looks like twitching)
      const last = gx === tx && gy === ty, cut = last ? Math.min(stopAt, d) : 0;
      me.wp = [Math.round(gx - dx / d * cut), Math.round(gy - dy / d * cut)];
      const v = Math.min(speed() * dt, d), ux = dx / d, uy = dy / d;
      const nx = me.x + ux * v, ny = me.y + uy * v;
      if (G.canStand(nx, ny, 10)) { me.x = nx; me.y = ny; }
      else if (G.canStand(nx, me.y, 10)) me.x = nx; else if (G.canStand(me.x, ny, 10)) me.y = ny;
      else { path = null; return false; }
      if (Math.abs(ux - uy) > 0.12) me.face = ux - uy < 0 ? -1 : 1; // the game's own facing rule (render.js sface): the view is slanted
      me.vx = Math.round(ux * speed()); me.vy = Math.round(uy * speed());
      return true;
    }
    const stuck = () => Date.now() - lastProg > 4000; // no real progress toward the goal for 4 s
    const skip = new Map(); // monster index -> until when this bot leaves it alone (it could not reach it)
    let lastT = Date.now(), hitT = 0, cast = 0;
    // logging off: the hero leaves the world (the game shows them gone); back in a few minutes where they left off
    function logOff(ms) {
      me.off = true; me.bye = 0; clearTimeout(timer); timer = null; BOT_IDS.delete(s.id);
      me.humans.clear(); me.pals.clear(); me.mobs = null; me.wb = null; me.tgt = -1; me.auto = null; me.cs = null; path = null;
      try { s.disconnect(); } catch { /* ignore */ }
      clearTimeout(offT); offT = ms > 0 ? setTimeout(logOn, ms) : null;
    }
    function logOn() {
      if (gone || Date.now() >= until) return;
      { const L = me.lead >= 0 ? team.get(me.lead) : null; if (L && L.off) return; } // the leader is away: wait for it (it calls the party back)
      const now = Date.now(); me.off = false; me.hp = 100; me.sessEnd = now + rnd(40, 140) * 60000;
      me.mode = "idle"; me.until = now + rnd(3000, 9000); lastT = now; lastProg = now; // a moment to look round after loading in
      try { s.connect(); } catch { /* ignore */ }
      for (const f of team.values()) if (f.lead === k && f.off && f.logOn) setTimeout(f.logOn, rnd(5000, 90000)); // the party joins again
    }
    me.logOn = logOn;
    function tick() {
      if (gone || me.off) return;
      const now = Date.now(), dt = Math.min(0.5, (now - lastT) / 1000); lastT = now;
      let moving = false;
      { const L = me.lead >= 0 ? team.get(me.lead) : null;
        if (L && L.off && me.mode !== "town" && me.mode !== "scroll") return logOff(-1); // the leader went: so does the party
        if (!L && !me.bye && now > me.sessEnd && me.mode !== "town" && me.mode !== "scroll" && me.mode !== "hunt") {
          me.bye = now + rnd(1500, 4000); me.mode = "idle"; me.until = now + 1e9; // done for now: a wave to anyone near, then off
          if (Math.random() < 0.4) me.em = { k: pick(["hi", "zzz", "heart"]), i: ++me.ei, t: now };
        }
        if (me.bye && now > me.bye) return logOff(rnd(4, 15) * 60000); }
      if (me.mode === "scroll" && now > me.until) { // a Hearth Scroll: gone from the field, standing in Hearthvale
        zone = "town"; G = TG; me.townAt = now; me.wb = null; me.mobs = null; me.humans.clear(); me.tgt = -1; path = null;
        me.x = TOWN.arrive[0] + rnd(-20, 20); me.y = TOWN.arrive[1] + rnd(-20, 20);
        // sell at Ilsa's first; now and then the healer, the storage keeper or the smith; then Tobin for the fare back
        me.todo = [{ p: TOWN.shop, w: rnd(6000, 14000), em: "thx" }];
        if (Math.random() < 0.3 && TOWN.heal) me.todo.push({ p: TOWN.heal, w: rnd(3000, 6000) });
        if (Math.random() < 0.25 && TOWN.storage) me.todo.push({ p: TOWN.storage, w: rnd(4000, 9000) });
        if (Math.random() < (me.lv >= 10 ? 0.4 : 0.1) && TOWN.smith && me.wr < 7) me.todo.push({ p: TOWN.smith, w: rnd(5000, 10000), refine: 1 }); // a try or three at Brannoc's anvil
        // a novice that reached Lv 10: first to Guildmaster Corvin at the Guild Hall to take a job
        if (me.jobDue && TOWN.job) me.todo.unshift({ p: TOWN.job, w: rnd(7000, 12000), job: 1 });
        // sometimes hang about the square for a bit before heading off, as players do between errands
        if (Math.random() < 0.35) me.todo.splice(1, 0, { p: [TOWN.arrive[0] + rnd(-90, 90), TOWN.arrive[1] + rnd(-70, 70)], w: rnd(6000, 20000), em: pick(EMOTES) });
        // now and then on to the capital through the west gate: a few of its keepers (the high levels favour the
        // refiners), maybe a stroll in the gardens, then back east through the gate to Tobin
        if (CAP && Math.random() < me.capP) {
          const S = CAP.stops, keep = me.lv >= 40 || me.wr >= 7 ? [S.smith, S.awaken, S.fuse, S.smith, S.shop, S.alchemy] : [S.shop, S.dye, S.library, S.seer, S.alchemy, S.shop];
          const idle = [S.flowers, S.noble, S.bard, S.herald, S.board];
          const cap = [{ p: CAP.townGate, w: 300, to: "capital" }];
          for (let i = rnd(1, 2.99) | 0; i > 0; i--) { const q = pick(keep); cap.push({ p: q, w: rnd(5000, 14000), em: Math.random() < 0.5 ? "thx" : null, ...(q === S.smith && me.wr < 10 ? { refine: 2 } : {}), ...(q === S.dye ? { dye: 1 } : {}) }); }
          if (Math.random() < 0.6) cap.splice(1 + ((Math.random() * cap.length) | 0), 0, { p: pick(idle), w: rnd(5000, 18000), em: Math.random() < 0.5 ? pick(EMOTES) : null });
          cap.push({ p: CAP.gate, w: 300, to: "town" });
          me.todo.push(...cap);
        }
        me.todo.push({ p: TOWN.warp, w: rnd(2000, 4500), back: true });
        me.mode = "town"; me.until = now + 1e9; me.stopT = 0; lastProg = now; lastD = 1e9;
      }
      if (me.mode === "town") {
        const st = me.todo[0];
        if (!me.stopT) { // walking to the next keeper (or as near as the counter lets a hero stand)
          moving = step(dt, st.p[0], st.p[1], 40);
          if (!moving || stuck()) { me.stopT = now + st.w; moving = false; if (st.em && Math.random() < 0.6) me.em = { k: st.em, i: ++me.ei, t: now };
            if (st.job && cls === "novice") { // the job change: a new job and its weapon and clothes, a cheer and the job's first skill
              me.jobDue = false; [cls, weapon] = pick(CLS.slice(1)); me.ar = cls === "arcanist" || cls === "cleric" ? "robe" : "vest";
              setTimeout(() => { me.em = { k: pick(["star", "gg", "smile"]), i: ++me.ei, t: Date.now() }; }, rnd(1500, 3000));
              setTimeout(() => { me.sc.push({ i: ++me.sci, k: OPENER[cls] }); if (me.sc.length > 6) me.sc.shift(); }, rnd(4000, 6000));
            }
            if (st.dye && Math.random() < 0.5) setTimeout(() => { if (me.off || gone) return; me.wd = wardFor(me.lv) || wardFor(me.lv); me.em = { k: pick(["star", "heart", "smile"]), i: ++me.ei, t: Date.now() }; }, rnd(4000, 8000)); // a new look from the dyer, and a little cheer
            if (st.refine) { me.rfLeft = 1 + Math.floor(rnd(0, 3)); me.rfT = now + rnd(1500, 3000); me.rfRoyal = st.refine === 2; me.stopT = now + Math.max(st.w, me.rfLeft * 5000 + 2500); }
          }
        } else if (me.rfLeft > 0 && now > me.rfT) { // one try at the anvil: the game shows the strikes, the sound and +N! or −1 to everyone near
          const next = me.wr + 1, odds = (me.rfRoyal ? ROYAL_REFINE : REFINE_CHANCE)[next] ?? 0;
          if (next > (me.rfRoyal ? 10 : 7)) me.rfLeft = 0;
          else {
            const ok = Math.random() < odds; me.wr = ok ? next : Math.max(0, me.wr - 1); me.rf = { i: ++me.rfi, ok: ok ? 1 : 0, id: weapon, n: next };
            me.rfLeft--; me.rfT = now + rnd(4200, 6500);
            if (!ok) me.rfLeft = Math.random() < 0.5 ? 0 : me.rfLeft; // a fail: often enough for today
            if (ok && next >= 6 || !ok) setTimeout(() => { me.em = { k: ok ? pick(["star", "wow", "gg"]) : pick(["cry", "sweat", "angry"]), i: ++me.ei, t: Date.now() }; }, 2200);
          }
        } else if (now > me.stopT) {
          me.todo.shift(); me.stopT = 0; path = null; lastProg = now; lastD = 1e9;
          if (st.to === "capital") { zone = "capital"; G = CG; me.x = CAP.arrive[0] + rnd(-16, 16); me.y = CAP.arrive[1] + rnd(-24, 24); }
          else if (st.to === "town") { zone = "town"; G = TG; me.x = CAP.townBack[0] + rnd(-10, 10); me.y = CAP.townBack[1] + rnd(-20, 20); }
          if (st.to && !G.canStand(me.x, me.y, 10)) { const a = st.to === "town" ? CAP.townBack : CAP.arrive; me.x = a[0]; me.y = a[1]; }
          if (st.back) { // Tobin's fare: back to the field, bag empty, fully healed
            // outgrown this field (on its own, not in a party): Tobin takes it to one that fits its level now
            if (me.lead < 0 && !Object.values(LEADS).includes(k) && me.lv > hi) {
              const nx = FIELDS.find((f) => f[1] <= me.lv && me.lv <= f[2] && f[2] > hi && f[0] !== home && TOWN.fields[f[0]] && groundOf(f[0]));
              if (nx) { home = nx[0]; HG = groundOf(home); lo = nx[1]; hi = nx[2]; }
            }
            zone = home; G = HG; me.bag = 0; me.cap = rnd(55, 90); me.hp = 100; me.mobs = null; me.humans.clear();
            me.x = (TOWN.fields[home] || [me.x])[0] + rnd(-20, 20); me.y = (TOWN.fields[home] || [0, me.y])[1] + rnd(-20, 20);
            if (!G.canStand(me.x, me.y, 10)) ({ x: me.x, y: me.y } = spot());
            me.mode = "rest"; me.until = now + rnd(2000, 5000);
          }
        }
      } else if (me.mode !== "scroll" && now > me.until) choose();
      if (me.mode === "follow") { // walk to a spot beside the leader
        const L = team.get(me.lead);
        if (!L || L.zone !== zone) me.until = 0;
        else { const a = me.k * 2.1; moving = step(dt, L.x + Math.cos(a) * 45, L.y + Math.sin(a) * 35, 20); if (!moving) me.until = 0; }
      }
      if (me.mode === "loot") { moving = step(dt, me.tx, me.ty, 6); if (!moving && me.until - now > 1500) me.until = now + rnd(600, 1400); }
      if (me.mode === "walk") {
        if (now < (me.pauseT || 0)) moving = false; // a short stop to look around
        else if (Math.random() < 0.012) { me.pauseT = now + rnd(500, 2200); lastProg = now + 2200; }
        else if (me.via) { moving = step(dt, me.via.x, me.via.y, 24); if (!moving || stuck()) { me.via = null; lastProg = now; lastD = 1e9; } }
        else { moving = step(dt, me.tx, me.ty, 8); if (!moving || stuck()) me.until = 0; }
      }
      if (me.mode === "hunt") {
        const tm = mob(me.tgt);
        if (tm && (tm[3] & 1) && now - hitT < 4000) { // it fell to this bot: walk over and pick up the loot like a player would
          me.bag += rnd(4, 9); me.chain = Math.random() < me.keen;
          { const md = G.mobs && G.mobs[me.tgt], gain = Math.round((md && (BOT_EXP[md.type] || (md.d && md.d.lv ? md.d.lv * 9 : 0))) * (md && md.elite ? 2 : 1)) || 0; me.exp = (me.exp || 0) + gain; me.kills = (me.kills || 0) + 1; }
          if (cls === "novice" && me.hp < 92 && Math.random() < 0.5) { me.sc.push({ i: ++me.sci, k: "firstaid" }); if (me.sc.length > 6) me.sc.shift(); me.hp = Math.min(100, me.hp + 12); } // a novice patches up with First Aid
          // a boss (or the world boss) down: players cheer the fight, a "gg" or a "wow" a moment after it falls
          if ((isBoss(me.tgt) || (me.wb && me.tgt === me.wb.i)) && Math.random() < 0.75) setTimeout(() => { if (me.off || gone) return; me.em = { k: pick(["gg", "gg", "wow", "star"]), i: ++me.ei, t: Date.now() }; }, rnd(900, 2600));
          me.mode = "loot"; me.tx = tm[0] + rnd(-12, 12); me.ty = tm[1] + rnd(-12, 12); me.until = now + rnd(2500, 4000); me.tgt = -1;
        } else if (!okMob(me.tgt)) me.until = 0;
        else {
          const m = mob(me.tgt), reach = cls === "arcanist" || cls === "ranger" ? 180 : 40;
          const d0 = Math.hypot(m[0] - me.x, m[1] - me.y);
          // a ranger or arcanist steps back when the monster gets right up close, then shoots again from range
          if (reach > 100 && d0 < 50 && !me.kite && now > (me.kiteT || 0) && Math.random() < 0.6) {
            const kx = me.x + (me.x - m[0]) / (d0 || 1) * 110, ky = me.y + (me.y - m[1]) / (d0 || 1) * 110;
            me.kiteT = now + 5000; if (G.canStand(kx, ky, 10) && G.lineClear(me.x, me.y, kx, ky, 10)) me.kite = { x: kx, y: ky };
          }
          if (me.kite) { moving = step(dt, me.kite.x, me.kite.y, 6); if (!moving || now > me.kiteT - 3500) { me.kite = null; moving = false; } }
          else moving = step(dt, m[0], m[1], reach);
          const dm = Math.hypot(m[0] - me.x, m[1] - me.y);
          if (moving && stuck()) { skip.set(me.tgt, Date.now() + 60000); me.until = 0; moving = false; }
          else if (!moving && dm > reach + 30) { skip.set(me.tgt, Date.now() + 60000); me.until = 0; } // walled off: try another
          else if (dm <= reach + 30 && !me.cs && SKILL[cls] && now > hitT && Math.random() < 0.22) { me.cs = SKILL[cls]; hitT = now + rnd(500, 800); } // show the cast first
          else if (dm <= reach + 30 && now > hitT) { // a hit every ~0.9 s, only when really in reach
            hitT = now + SWING[cls] * rnd(0.85, 1.2); { const fx = m[0] - me.x - (m[1] - me.y); if (Math.abs(fx) > 12) me.face = fx < 0 ? -1 : 1; }
            const boss = isBoss(me.tgt), wbHit = !!(me.wb && me.tgt === me.wb.i);
            const mhp = (G.mobs && G.mobs[me.tgt] && G.mobs[me.tgt].d.hp) || 100; // about ten hits a monster, like a hero who belongs in this field
            if (me.fightM !== me.tgt) { me.fightM = me.tgt; me.fightT = now; }
            // a long fight (an elite, or a tough one for this level) gets finished the way a player would: harder hits
            if (me.cs) { me.sc.push({ i: ++me.sci, k: me.cs, m: me.tgt }); if (me.sc.length > 6) me.sc.shift(); } // the game draws it (v2.3.312 sharefx.js)
            const boost = (me.cs ? rnd(1.5, 1.9) : 1) * (boss ? 1 : 1 + Math.max(0, (now - me.fightT - 9000) / 4000)); me.cs = null;
            // a boss is a real fight: about 35 hits for one helper (a party of three takes it in about a quarter of a minute);
            // on a world boss a helper only chips in, so the real players there do most of the work
            const base = wbHit ? rnd(14, 26) + me.lv * 2.2 : boss ? mhp / rnd(28, 40) : Math.max(rnd(14, 26) + me.lv * 2.2, mhp / rnd(8, 13));
            me.hx.push({ i: ++me.hi, m: me.tgt, d: Math.round(base * SWING[cls] / 950 * boost) }); if (me.hx.length > 6) me.hx.shift(); cast++;
          }
        }
      }
      // a real player walks up: now and then a friendly emote back, at most once per player every few minutes
      for (const [id, h] of me.humans) {
        if (now - h.t > 5000 || Math.hypot(h.x - me.x, h.y - me.y) > 160 || (me.greet.get(id) || 0) > now) continue;
        me.greet.set(id, now + 300000);
        if (Math.random() < (me.auto ? 0.15 : 0.5)) setTimeout(() => { if (me.off || gone) return; faceTo(h.x, h.y); me.em = { k: pick(["smile", "heart", "note", "star"]), i: ++me.ei, t: Date.now() }; }, rnd(600, 2000));
      }
      // standing about (resting, waiting, at a counter): turn to watch a real player walk past, or glance the other way now and then
      if (!moving && me.mode !== "afk" && me.mode !== "hunt" && Math.random() < 0.05) {
        let w = null; for (const h of me.humans.values()) if (now - h.t < 3000 && h.mv && Math.hypot(h.x - me.x, h.y - me.y) < 150) { w = h; break; }
        if (w) faceTo(w.x, w.y); else if (Math.random() < 0.5) me.face = -me.face;
      }
      // a level now and then, and HP that drifts (the server's monsters hit back, but a helper never goes down)
      // a level when its EXP bar fills from the monsters it has finished (the game shows the pillar of light); players often cheer
      if (me.lv < 99 && me.exp >= expNeed(me.lv)) {
        me.exp -= expNeed(me.lv); me.lv++; if (me.lv >= 99) me.exp = 0;
        if (cls === "novice" && me.lv >= 10) me.jobDue = true; if (Math.random() < 0.6) setTimeout(() => { me.em = { k: pick(["star", "heart", "smile"]), i: ++me.ei, t: Date.now() }; }, rnd(1200, 3000));
        console.log(`world bots: ${name} reached Lv ${me.lv} in ${zone} (${me.kills || 0} kills)`);
      }

      me.hp = Math.max(55, Math.min(100, me.hp + (me.mode === "hunt" ? -rnd(0, 1.2) : me.mode === "rest" ? 3 : 0.3)));
      // the connection quality dot: a real ping wanders a little and spikes now and then (players round it to 10 ms)
      if (Math.random() < 0.2) me.pgNow = Math.max(20, (me.pgNow || me.pg) * 0.8 + me.pg * 0.2 + rnd(-8, 8) + (Math.random() < 0.01 ? rnd(80, 250) : 0));
      const mh = 200 + me.lv * 45;
      me.zone = zone;
      // positions to a tenth of a pixel: whole numbers wobble enough to flip a hero walking straight up the screen
      s.emit("presence", { v: 1, n: name, c: cls, z: zone, x: Math.round(me.x * 10) / 10, y: Math.round(me.y * 10) / 10, f: me.face, b: 0, lk: me.look, rb: 0, j3: 0, bt: 0,
        lv: me.lv, pg: Math.round((me.pgNow || me.pg) / 10) * 10, dz: 2, dm: 1, mv: moving ? 1 : 0, sp: moving ? speed() : 0, ...(me.riding ? { rd: me.riding } : {}), ...(moving && me.wp ? { vx: me.vx, vy: me.vy, wp: [me.wp] } : {}),
        st: me.mode === "rest" ? 1 : 0, d: 0, w: weapon, h: me.h, ...(me.wd ? { wd: me.wd } : {}), ar: me.ar, hp: Math.round(mh * me.hp / 100), mh, ch: [], em: me.em,
        id: "bot" + k, zt: 0, hd: me.mode === "afk" ? 1 : 0, hx: me.hx, ...(me.mode === "hunt" && me.tgt >= 0 ? { tg: me.tgt } : {}), ti: "Helper", ...(me.cs ? { cs: me.cs } : {}), ...(me.sc.length ? { sc: me.sc } : {}), ...(me.rf ? { rf: me.rf } : {}), ...(petNow(now, moving) || {}), ts: now });
      timer = setTimeout(tick, moving ? 200 : me.mode === "hunt" ? 300 : 1000);
    }
    return { stop: () => { gone = true; clearTimeout(timer); clearTimeout(offT); BOT_IDS.delete(s.id); try { s.disconnect(); } catch { /* ignore */ } } };
  }
  return { stop };
}

module.exports = { startWorldBots, BOT_IDS };
