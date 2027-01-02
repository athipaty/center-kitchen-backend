const mongoose = require("mongoose");

// "Can a wheelchair get in?": one answer per phone and place. The place is its
// name in small letters without spaces, and where it is. No user text is stored.
const smokeAccessVoteSchema = new mongoose.Schema(
  {
    _id: { type: String }, // device hash : place : about where
    device: { type: String, required: true },
    key: { type: String, required: true },
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    value: { type: Number, required: true }, // 1 yes, 2 partly, 3 no
    at: { type: Date, default: () => new Date(), expires: 2 * 365 * 86_400 }, // places change
  },
  { versionKey: false, collection: "smokeaccessvotes" }
);

module.exports = mongoose.model("SmokeAccessVote", smokeAccessVoteSchema);
