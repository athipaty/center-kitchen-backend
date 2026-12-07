const mongoose = require("mongoose");

// News on the notice board at the gate arch between Hearthvale and Aurelmark (routes/embervale/news.js, game js/gatenews.js).
// Only admins (EMBERVALE_ADMINS) write news. Each post has an English and a Thai text; the game shows the one for its language.
// Stored in "ember_news".
const emberNewsSchema = new mongoose.Schema(
  {
    title: { type: String, default: "" },   // short headline shown on the arch (English)
    titleTh: { type: String, default: "" }, // the same in Thai (empty: the English is shown)
    text: { type: String, default: "" },    // the full message on the board (English)
    textTh: { type: String, default: "" },
    pin: { type: Boolean, default: false }, // pinned posts come first
    by: { type: String, default: "" },
    at: { type: Date, default: Date.now },
    edited: { type: Date, default: null },
  },
  { versionKey: false }
);
emberNewsSchema.index({ pin: -1, at: -1 });

module.exports = mongoose.model("EmberNews", emberNewsSchema, "ember_news");
