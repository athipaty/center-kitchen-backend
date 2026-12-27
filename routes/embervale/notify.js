// Phone notifications for the game's owner through ntfy (https://ntfy.sh). Off unless EMBERVALE_NTFY_TOPIC is set.
//   - "someone is playing": when the game goes from nobody online to someone online (at most once every 10 minutes)
//   - player-count milestones (5, 10, 20, 50 ...), each once per Thai day
//   - new accounts, gathered for a minute so a rush of sign-ups is one notification
//   - new Android testers (routes/embervale/testers.js), gathered the same way: only how many, never an email or a name,
//     because players are told only the game team sees those and a topic can be read by anyone who knows it
// EMBERVALE_NTFY_URL picks another ntfy server (default https://ntfy.sh). The topic name acts as its password on
// ntfy.sh, so it lives only in the server's environment.
const topic = () => String(process.env.EMBERVALE_NTFY_TOPIC || "").trim();
const base = () => String(process.env.EMBERVALE_NTFY_URL || "https://ntfy.sh").replace(/\/+$/, "");

const FIRST_GAP_MS = 10 * 60_000;
const MILESTONES = [5, 10, 20, 50, 100, 200, 500, 1000];
const CHECK_MS = 30_000;

let send = async (msg) => {
  const r = await fetch(base() + "/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(msg) });
  if (!r.ok) throw new Error("ntfy " + r.status);
};

async function notify(title, message, tags = [], priority = 3) {
  const t = topic();
  if (!t) return false;
  try {
    await send({ topic: t, title, message, tags, priority, click: "https://ro-six-bay.vercel.app" });
    return true;
  } catch (e) {
    console.warn("[embervale] ntfy failed:", e.message);
    return false;
  }
}

const thaiDay = (t) => new Date(t + 7 * 3600e3).toISOString().slice(0, 10);
const W = { last: 0, firstAt: 0, day: "", top: 0, timer: null };

// one check of the player count (exported for the test)
async function checkOnline(n, now = Date.now()) {
  const day = thaiDay(now);
  if (day !== W.day) { W.day = day; W.top = 0; }
  const out = [];
  if (W.last === 0 && n > 0 && now - W.firstAt >= FIRST_GAP_MS) {
    W.firstAt = now;
    out.push(notify("🎮 มีคนเข้าเกมแล้ว!", `ออนไลน์ตอนนี้ ${n} คน`, ["video_game"], 4));
  }
  const hit = MILESTONES.filter((m) => n >= m && m > W.top).pop();
  if (hit) {
    W.top = hit;
    out.push(notify(`📈 ออนไลน์ถึง ${hit} คนแล้ว!`, `ตอนนี้มีผู้เล่นออนไลน์ ${n} คน`, ["chart_with_upwards_trend"], 4));
  }
  W.last = n;
  await Promise.all(out);
}

function startOnlineWatch(onlineCount) {
  if (W.timer || !topic()) return;
  W.timer = setInterval(() => { checkOnline(onlineCount()).catch(() => {}); }, CHECK_MS);
  W.timer.unref?.();
}

// new accounts: gathered for a minute
const NEW = { names: [], timer: null };
function newAccount(username, how) {
  if (!topic()) return;
  NEW.names.push(how === "google" ? `${username} (Google)` : username);
  if (NEW.timer) return;
  NEW.timer = setTimeout(() => {
    const names = NEW.names.splice(0); NEW.timer = null;
    const title = names.length === 1 ? "🆕 มีบัญชีใหม่!" : `🆕 มีบัญชีใหม่ ${names.length} บัญชี!`;
    notify(title, names.slice(0, 15).join(", ") + (names.length > 15 ? ` และอีก ${names.length - 15}` : ""), ["tada"]);
  }, 60_000);
  NEW.timer.unref?.();
}

// new Android testers: gathered for a minute; total = everyone on the list now
const TST = { n: 0, total: 0, timer: null };
const TESTERS_NEEDED = 12;
function newTester(total, wait = 60_000) {
  if (!topic()) return;
  TST.n++; TST.total = total;
  if (TST.timer) return;
  TST.timer = setTimeout(() => {
    const n = TST.n, all = TST.total, left = TESTERS_NEEDED - all; TST.n = 0; TST.timer = null;
    notify(n === 1 ? "📱 มีคนสมัครทดสอบแอป!" : `📱 มีคนสมัครทดสอบแอป ${n} คน!`,
      `ในรายชื่อเกมมี ${all} คนแล้ว ` + (left > 0 ? `ขาดอีก ${left} คนจะครบ ${TESTERS_NEEDED}` : `ครบ ${TESTERS_NEEDED} คนแล้ว 🎉`) + " เปิดดูอีเมลในเกมที่ Scout Nova แล้วเพิ่มใน Play Console", ["clap"], 4);
  }, wait);
  TST.timer.unref?.();
}

module.exports = { notify, startOnlineWatch, checkOnline, newAccount, newTester, _setSend: (f) => { send = f; }, _W: W };
