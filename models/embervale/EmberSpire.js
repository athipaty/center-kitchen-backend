const mongoose = require("mongoose");

// The Sigil Spire (routes/embervale/spire.js), one per account: its coins, this week's cleared floors and best floor.
const emberSpireSchema = new mongoose.Schema(
  {
    acct: { type: String, required: true, unique: true }, // username
    coins: { type: Number, default: 0 },
    week: { type: String, default: "" },    // the Thai Monday this week began, "2026-12-21"
    got: { type: Number, default: 0 },      // coins earned this week
    fl: { type: [Number], default: [] },    // floors already paid this week
    best: { type: Number, default: 0 },     // highest floor cleared this week, and by whom
    bestLv: { type: Number, default: 0 },
    bestName: { type: String, default: "" },
    bestCls: { type: String, default: "" },
    bestAt: { type: Number, default: 0 },
    prev: { type: mongoose.Schema.Types.Mixed, default: null },   // the same for the last week played: { week, best, lv, name, at }
    heroes: { type: mongoose.Schema.Types.Mixed, default: {} },   // "<hero name as hex>" -> highest floor ever
    pend: { type: [mongoose.Schema.Types.Mixed], default: [] },   // bought or won, not yet confirmed by the game: { r, id, n, b }
    cday: { type: String, default: "" },    // the Thai day of the boss chests below
    sg: { type: String, default: "" },      // the last invasion of Hearthvale (siege.js) this account got its chest for
    cfl: { type: [Number], default: [] },   // boss floors whose chest was opened that day
  },
  { timestamps: true, minimize: false }
);
emberSpireSchema.index({ week: 1, best: -1 });

module.exports = mongoose.model("EmberSpire", emberSpireSchema, "ember_spire");
