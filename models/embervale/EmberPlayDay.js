const mongoose = require("mongoose");

// One small summary per device and day (owner request, game v2.3.699): who comes back, what gets used, how well the game
// runs. No hero name, account, chat or address: a random id the game makes on the device. The game sends today's totals now
// and then and the row is written over. Rows delete themselves after 90 days. Stored in "ember_playdays".
const emberPlayDaySchema = new mongoose.Schema(
  {
    pid: { type: String, required: true },  // random id from the game (localStorage), not tied to an account
    day: { type: String, required: true },  // Thai calendar day, "2026-12-24"
    at: { type: Date, default: Date.now },
    first: { type: String, default: "" },   // the first day on this device
    old: { type: Boolean, default: false }, // played before this summary existed: the real first day is not known
    ver: { type: String, default: "" },
    lv: { type: Number, default: 0 },
    cls: { type: String, default: "" },
    play: { type: Number, default: 0 },     // seconds
    f: { type: Object, default: {} },       // features used, counts (FEATS in routes/embervale/playday.js)
    w: { type: Object, default: {} },       // windows opened, counts
    fps: { type: Number, default: 0 },      // average frame rate, without the seconds a phone rests at 30 on purpose
    fn: { type: Number, default: 0 },       // seconds in that average
    ln: { type: Number, default: 0 },       // all seconds measured
    lo: { type: Number, default: 0 },       // of those, seconds under 20 a second
    q3: { type: Number, default: 0 },       // of those, seconds at the lowest picture quality
    dev: { type: Object, default: {} },     // phone or computer, system, memory, app or browser
  },
  { versionKey: false }
);
emberPlayDaySchema.index({ pid: 1, day: 1 }, { unique: true });
emberPlayDaySchema.index({ day: 1 });
emberPlayDaySchema.index({ at: 1 }, { expireAfterSeconds: 90 * 86400 });

module.exports = mongoose.model("EmberPlayDay", emberPlayDaySchema, "ember_playdays");
