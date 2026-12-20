const mongoose = require("mongoose");

// A new player's first days (owner request, game v2.3.567): what they did and where they stopped, to learn why new
// players leave. No names or emails: one row per new device, keyed by a random id the game makes. The game only sends
// during a player's first 3 days; rows delete themselves 30 days after the first visit. Stored in "ember_journeys".
const emberJourneySchema = new mongoose.Schema(
  {
    jid: { type: String, required: true, unique: true }, // random id from the game (localStorage), not tied to an account
    first: { type: Date, default: Date.now },
    last: { type: Date, default: Date.now },
    ver: { type: String, default: "" },
    dev: { type: Object, default: {} },   // phone or computer, system, browser, screen, app or browser, language
    loadMs: { type: Number, default: 0 },  // first visit: page open -> title screen
    visits: { type: Number, default: 0 },
    days: { type: [String], default: [] }, // the calendar days (Thai time) they played
    play: { type: Number, default: 0 },    // seconds of play, all visits
    lv: { type: Number, default: 1 },
    cls: { type: String, default: "" },
    zone: { type: String, default: "" },
    kills: { type: Number, default: 0 },
    deaths: { type: Number, default: 0 },
    errs: { type: Number, default: 0 },
    flags: { type: [String], default: [] }, // milestones reached: title, start, kill1, lv2, lv5, lv10, job, min5, min20, back, day2, ...
    mood: { type: String, default: "" },    // the quick question: good / ok / bad / skip
    reasons: { type: [String], default: [] },
    old: { type: Boolean, default: false }, // turned out to be a returning player (a high-level hero): left out of the report
    q: { type: Object, default: null },     // the state when they last left (closed or hid the game)
    steps: { type: [Object], default: [] }, // the most recent events {k, t, d, s}
  },
  { versionKey: false }
);
emberJourneySchema.index({ first: 1 }, { expireAfterSeconds: 30 * 86400 });
emberJourneySchema.index({ last: -1 });

module.exports = mongoose.model("EmberJourney", emberJourneySchema, "ember_journeys");
