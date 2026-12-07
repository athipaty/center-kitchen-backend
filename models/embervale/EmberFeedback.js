const mongoose = require("mongoose");

// Feedback notes players leave with Wren the Listener in Hearthvale (routes/embervale/feedback.js).
// Each note belongs to the account that wrote it; only that account (or an admin) can change or remove it.
// Stored in "ember_feedback".
// (game v2.3.91) replies: other players (and the poster) answer a note with their own idea on the same topic
const replySchema = new mongoose.Schema(
  {
    user: { type: String, required: true },
    name: { type: String, default: "" },
    text: { type: String, default: "" },
    at: { type: Date, default: Date.now },
    edited: { type: Date, default: null },
    tr: { type: { to: String, text: String, src: String }, default: null }, // (game v2.3.112) the translation into the other language (utils/embervale/translate.js); src = the text it was made from
  },
  { versionKey: false }
);
const emberFeedbackSchema = new mongoose.Schema(
  {
    user: { type: String, required: true, index: true }, // account username (from the login token)
    name: { type: String, default: "" },                 // the character's name when it was written
    text: { type: String, default: "" },
    v: { type: String, default: "" },                    // game version
    at: { type: Date, default: Date.now },
    edited: { type: Date, default: null },
    replies: { type: [replySchema], default: [] },
    tr: { type: { to: String, text: String, src: String }, default: null }, // (game v2.3.112) the translation into the other language (utils/embervale/translate.js); src = the text it was made from
  },
  { versionKey: false }
);
emberFeedbackSchema.index({ at: -1 });

module.exports = mongoose.model("EmberFeedback", emberFeedbackSchema, "ember_feedback");
