// server.js
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const { createServer } = require("http");
const { Server } = require("socket.io");
// override:true so this project's own .env always wins over any stray OS-level environment
// variable of the same name (e.g. a stale ANTHROPIC_API_KEY set globally on a dev machine) —
// dotenv's default behavior is to NOT overwrite an already-set process.env var, which silently
// shadows .env with whatever else happens to be set outside this project. No effect in
// production (Render injects env vars directly, there's no .env file to load there).
require("dotenv").config({ override: true });

const rateLimit = require('express-rate-limit');
// Which apps this process serves (set per Render service):
//   SERVER_ROLE=embervale  only the Embervale game (its own Render service: no other routes, no scheduled jobs)
//   (unset)                every app, as before; EMBERVALE_OFF=1 then leaves the game out (once it has its own service)
const GAME_ONLY = process.env.SERVER_ROLE === "embervale";
const GAME_ON = GAME_ONLY || process.env.EMBERVALE_OFF !== "1";
const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: "*", methods: ["GET", "POST"] },
});
app.set('io', io);

// Requests pass through two proxy hops before reaching this process:
// Cloudflare's edge (fronts all *.onrender.com domains), then Render's own
// internal proxy. Trusting only 1 hop made Express read Cloudflare's edge
// IP -- which varies per request/PoP -- as the client, silently fragmenting
// every IP-keyed rate limiter below across many keys instead of one.
app.set('trust proxy', 2);

// Rate limiters
const addProductLimiter = rateLimit({ windowMs: 60_000, max: 15, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many add requests — slow down' } });
const checkLimiter      = rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many check requests — slow down' } });
const smokeLimiter      = rateLimit({ windowMs: 60_000, max: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests — slow down' } });

/* =====================
   MIDDLEWARE
===================== */
const allowedOrigins = [
  "http://localhost:3000",
  "http://localhost:5173",
  "https://athipaty-center-kitchen-frontend.vercel.app",
  "https://supplier-nine.vercel.app",
  "https://milk-tracker-rho-topaz.vercel.app",
  "https://wc7fr.csb.app",
  "https://frtstock.vercel.app",
  "https://productportal-jade.vercel.app",
  "https://frtforecast.vercel.app",
  "https://sgostock.vercel.app",
  "https://expense-six-red.vercel.app",
  "https://maesaiphayao.vercel.app",
  "https://maesaiphayao.go.th",
  "https://www.maesaiphayao.go.th",
  "https://my-react-app-eight-rust.vercel.app",
  "https://tong-alpha.vercel.app",
  "https://amazon-theta-liard.vercel.app",
  "https://puthailand.vercel.app",
  "https://egp-steel.vercel.app",
  "https://youtube-tan-sigma.vercel.app",
  "https://modu-high-1pde.vercel.app",
  "https://profile-kappa-sand.vercel.app",
  "https://craft-adventure.vercel.app",
  "https://market-aj1pbyokx-athipats-projects.vercel.app",
  "https://abt-global.vercel.app",
  "https://direkair.com",
  "https://www.direkair.com",
];
// Set once the market frontend is deployed (e.g. to Vercel) so its real
// origin doesn't need to be hardcoded here ahead of time.
if (process.env.MARKET_FRONTEND_URL) allowedOrigins.push(process.env.MARKET_FRONTEND_URL);
// Same for the Direk Air shop site until it's live on direkair.com.
if (process.env.DIREKAIR_FRONTEND_URL) allowedOrigins.push(process.env.DIREKAIR_FRONTEND_URL);

// Smoke Finder's API is public, read-mostly and credential-free, so any origin may call it
// (web app, future mobile app). It must come before the global cors below: that one ends
// preflight (OPTIONS) requests itself, without allow headers for origins not on the list.
app.use('/api/smoke', cors({ origin: '*', maxAge: 86400 }));
// Embervale (browser MMO) uses bearer tokens, no cookies, so it gets its own origin list
// here, ahead of the global cors below for the same preflight reason as Smoke Finder.
const embervaleOrigins = ["https://ro-six-bay.vercel.app", "http://localhost:8080"];
if (process.env.EMBERVALE_FRONTEND_URL) embervaleOrigins.push(process.env.EMBERVALE_FRONTEND_URL);
app.use('/api/embervale', cors({ origin: embervaleOrigins, maxAge: 86400 }));
app.use(cors({ origin: allowedOrigins, credentials: true }));
// gzip JSON/HTML responses. The ABT home page's lists are Thai text (~3 bytes/char), which
// compresses roughly 5-10x, and nothing here streams (no SSE), so this is safe globally.
app.use(require('compression')());
// Default limit is 100kb; ABT page saves send every block at once, and a full-page HTML block
// (Thai text, ~3 bytes/char) alone can approach that, so saves would fail with 413.
app.use(express.json({ limit: '1mb' }));

/* =====================
   ROUTES
===================== */
if (!GAME_ONLY) {
// --- ABT ---
app.use('/api/abt', require('./routes/abt'));

// --- Expense ---
app.use('/api/expenses',   require('./routes/expense/expenses'));
app.use('/api/fixed-bills',require('./routes/expense/fixedBills'));
app.use('/api/income',     require('./routes/expense/income'));

// --- Forecast ---
app.use('/api/forecast', require('./routes/forecast'));

// --- Milk ---
app.use('/api/milk', require('./routes/milk'));

// --- Craft Adventure (game) ---
app.use('/api/craft-adventure', require('./routes/craftAdventure'));

// --- Product Portal ---
app.use('/api/products', require('./routes/productportal'));

// --- Stock ---
app.use('/api/stock', require('./routes/stock'));

// --- Supplier ---
app.use('/suppliers', require('./routes/supplier'));

// --- Inventory ---
app.use('/upload',              require('./routes/inventory/upload'));
app.use('/count',               require('./routes/inventory/count'));
app.use('/catalog',             require('./routes/inventory/catalog'));
app.use('/api/inventory-filter',require('./routes/inventory/filter'));

// --- Recipe ---
app.use('/api/recipes',     require('./routes/recipe/recipes'));
app.use('/api/ingredients', require('./routes/recipe/ingredients'));
app.use('/api/monthly-stock', require('./routes/recipe/monthlyStock'));
app.use('/api/location-stock', require('./routes/recipe/locationStock'));
app.use('/api/visits', require('./routes/recipe/visits'));

// --- Modu High (second outlet — same app as Recipe, independent data) ---
app.use('/api/modu-high/recipes',          require('./routes/moduHigh/recipes'));
app.use('/api/modu-high/ingredients',      require('./routes/moduHigh/ingredients'));
app.use('/api/modu-high/inventory-filter', require('./routes/moduHigh/inventoryFilter'));
app.use('/api/modu-high/auth',             require('./routes/moduHigh/auth'));

// --- Shared ---
app.use('/auth', require('./routes/shared/auth'));
app.use('/api/admin', require('./routes/shared/storage'));

// --- Accounting (Express) ---
app.use('/api/accounting/auth',      require('./routes/accounting/auth'));
app.use('/api/accounting/gl',        require('./routes/accounting/gl'));
app.use('/api/accounting/accounts',  require('./routes/accounting/accounts'));
app.use('/api/accounting/materials', require('./routes/accounting/materials'));
app.use('/api/accounting/fgcost',    require('./routes/accounting/fgcost'));
app.use('/api/accounting/contact',   require('./routes/accounting/contact'));

// --- Amazon Tracker ---
app.post('/api/tracker',            addProductLimiter);
app.post('/api/tracker/check',      checkLimiter);
app.post('/api/tracker/check/:id',  checkLimiter);
app.use('/api/tracker', require('./routes/tracker'));
app.use('/api/orders', require('./routes/tracker/orders'));

// --- eBay ---
const ebayRouter = require('./routes/ebay');
app.use('/api/ebay', ebayRouter);
mongoose.connection.once('open', () => ebayRouter.setIo(io));

// --- Youtube (motion-comic series generator) ---
// Retired (no longer used): its scheduled job and "generate now" button render 3+ minute videos with Remotion (a
// headless Chrome), which needs far more memory than this service's small plan has. Set YOUTUBE_ON=1 to bring it back.
if (process.env.YOUTUBE_ON === "1") app.use('/api/youtube', require('./routes/youtube'));

// --- Profile (portfolio site binary assets: photo, certificate) ---
app.use('/api/profile', require('./routes/profile'));

// --- Grocery (Singapore supermarket price tracker) ---
app.use('/api/grocery', require('./routes/grocery'));

// --- Direk Air (shop site: admin login + customer photo gallery) ---
app.use('/api/direkair', require('./routes/direkair'));

// --- Market (local marketplace: nearby listings + in-app chat) ---
app.use('/api/market/auth', require('./routes/market/auth'));
app.use('/api/market/listings', require('./routes/market/listings'));
app.use('/api/market/conversations', require('./routes/market/conversations'));
app.use('/api/market/uploads', require('./routes/market/uploads'));
require('./routes/market/chatSocket').attachMarketChat(io);

}

// --- Embervale (browser MMO: player accounts, cloud saves, live play on the /embervale socket namespace) ---
if (GAME_ON) {
  app.use('/api/embervale', require('./routes/embervale'));
  require('./routes/embervale/socket').attachEmbervale(io);
}

// --- Smoke Finder (Singapore "can I smoke here?" check; CORS is set up above) ---
if (!GAME_ONLY) {
  // Bus times have their own limit (routes/smoke/transport.js).
  app.use('/api/smoke', (req, res, next) => (req.path.startsWith('/transport/') ? next() : smokeLimiter(req, res, next)), require('./routes/smoke'));
}

/* =====================
   DATABASE
===================== */
mongoose
  .connect(process.env.MONGO_URI)
  .then(() => {
    console.log("✅ Connected to MongoDB");
    if (GAME_ONLY) return; // the game's own service runs no scheduled jobs (the main service does)
    require("./jobs/trackerScheduler").start(io);
    if (process.env.YOUTUBE_ON === "1") require("./jobs/youtubeEpisodeScheduler").start(io); // retired, see /api/youtube above
    require("./jobs/egpCacheRefresh").start();
    // groceryPriceCheck disabled — it shares the same SCRAPER_API_KEY as the Amazon
    // tracker and its render=true FairPrice requests cost 10 credits each (30/day for
    // the 3 active products), invisible in the Amazon-only usage dashboard and mistaken
    // for an unexplained spike there. Re-enable once it's worth spending shared ScraperAPI
    // budget on again — for now only the Amazon tracker should be drawing on that key.
    // require("./jobs/groceryPriceCheck").start();
    require("./jobs/abtContactCleanup").start();
    require("./jobs/smokeAlerts").start();
    require("./routes/smoke/busAlerts").start();
    require("./jobs/smokeDigest").start();
    require("./jobs/smokeBackup").start();
    // fbPostScraper's daily cron disabled — confirmed dead end: ScraperAPI itself refuses
    // facebook.com requests outright ("Scraping this url is not allowed", their own ToS,
    // not a technical block we can route around), so every scheduled run would just burn
    // 10 credits on a guaranteed failure. The admin's manual "ทดสอบดึงโพสต์ล่าสุดตอนนี้"
    // button (POST /facebook-scrape-now) still works if this is ever worth revisiting —
    // the actual latest-post display is the admin-entered ตั้งค่าเว็บไซต์ fields now.
    // require("./jobs/fbPostScraper").start();
    // Graph API replacement for the scraper above — a no-op until FACEBOOK_PAGE_ACCESS_TOKEN is set.
    require("./jobs/fbGraphSync").start();
    // egpPhayaoRefresh disabled — the nationwide RSS it scans is too sparse for the
    // keyword-match approach to ever reliably find Phayao items (0 hits after 24+
    // cycles), and the RSS doesn't accept the moiId province filter (confirmed by
    // testing it directly). Needs either the gov open-data API (blocked by WAF at
    // registration) or CAPTCHA-gated search automation to actually fix.
    // require("./jobs/egpPhayaoRefresh").start();
  })
  .catch((err) => console.error("❌ MongoDB connection error:", err));

/* =====================
   HEALTH CHECK
===================== */
app.get("/", (req, res) => res.send(GAME_ONLY ? "Embervale game server is running 🚀" : "API is running 🚀")); // health check

/* =====================
   START SERVER
===================== */
const PORT = process.env.PORT || 5000;
httpServer.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  try { require('./routes/embervale/worldbots').startWorldBots(PORT); } catch (e) { console.log('world bots:', e.message); } // EMBER_BOTS, EMBER_BOTS_UNTIL
});
