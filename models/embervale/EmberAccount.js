const mongoose = require("mongoose");

// One Embervale player account, its three character slots and its shared storage.
// Stored in its own "ember_accounts" collection so it never mixes with other projects' data.
const emberAccountSchema = new mongoose.Schema(
  {
    username: { type: String, required: true, unique: true, lowercase: true, trim: true },
    // empty for an account made with Google sign-in (it logs in with Google only, until linked otherwise)
    passwordHash: { type: String, default: "" },
    // Google sign-in (routes/embervale/google.js): the Google account's id ("sub"); no email or name is kept
    googleSub: { type: String, default: undefined, index: { unique: true, sparse: true } },
    // The game's own save format ({ v: 1, p: {...} }), written by the client.
    // Validated for shape and size in routes/embervale/index.js.
    character: { type: mongoose.Schema.Types.Mixed, default: null },
    characterSavedAt: { type: Date, default: null },
    // character slots 2 to 6 (?slot=1 .. ?slot=5 in routes/embervale/index.js); slot 1 is "character" above
    character1: { type: mongoose.Schema.Types.Mixed, default: null },
    character1SavedAt: { type: Date, default: null },
    character2: { type: mongoose.Schema.Types.Mixed, default: null },
    character2SavedAt: { type: Date, default: null },
    character3: { type: mongoose.Schema.Types.Mixed, default: null },
    character3SavedAt: { type: Date, default: null },
    character4: { type: mongoose.Schema.Types.Mixed, default: null },
    character4SavedAt: { type: Date, default: null },
    character5: { type: mongoose.Schema.Types.Mixed, default: null },
    character5SavedAt: { type: Date, default: null },
    // storage shared by every character on the account (an array of item entries); null until first used.
    // storageRev goes up on every change so two devices cannot both take the same item.
    storage: { type: mongoose.Schema.Types.Mixed, default: null },
    storageRev: { type: Number, default: 0 },
    // Brannoc's daily ore, counted per account (routes/embervale/orebuy.js)
    oreDay: { type: String, default: undefined },
    oreEmber: { type: Number, default: undefined },
    oreGlint: { type: Number, default: undefined },
    // moderation (routes/embervale/mod.js): no chat until mutedUntil, no live play until bannedUntil
    mutedUntil: { type: Date, default: null },
    bannedUntil: { type: Date, default: null },
    banReason: { type: String, default: "" },
    // ranked arena (routes/embervale/arena.js): { r: rating, w, l, d, name: last character name }
    arena: { type: mongoose.Schema.Types.Mixed, default: undefined },
    // save checks (routes/embervale/savecheck.js): gold the server handed over (trades, player shops) since the last
    // save, so that save's gold jump is not counted against the player
    ckGold: { type: Number, default: 0 },
    // which device has each character open (routes/embervale/index.js): { "<slot>": session id }. Opening a character
    // elsewhere makes a new id, and saves from the old screen are refused, so a phone left in the background cannot
    // save its old copy over what was done since on another device
    live: { type: mongoose.Schema.Types.Mixed, default: undefined },
  },
  { timestamps: true, minimize: false }
);

module.exports = mongoose.model("EmberAccount", emberAccountSchema, "ember_accounts");
