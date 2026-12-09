const mongoose = require("mongoose");

// Embervale save checks (routes/embervale/savecheck.js): a save that looked impossible (hard) or unusual (soft).
// Admins read these; nothing is punished automatically. Stored in the "ember_flags" collection.
const flagSchema = new mongoose.Schema(
  {
    username: { type: String, required: true },
    slot: { type: Number, default: 0 },
    name: { type: String, default: "" },   // the hero's name
    lv: { type: Number, default: 0 },
    hard: { type: [String], default: [] }, // impossible in honest play
    soft: { type: [String], default: [] }, // only unusual
    refused: { type: Boolean, default: false }, // the save was not stored (EMBERVALE_SAVECHECK=enforce)
    key: { type: String, default: "" },    // the same problems in short, so one is not written again within an hour
    cleared: { type: Boolean, default: false },
  },
  { timestamps: true, minimize: false }
);
flagSchema.index({ username: 1, slot: 1, createdAt: -1 });
flagSchema.index({ createdAt: -1 });

module.exports = mongoose.model("EmberFlag", flagSchema, "ember_flags");
