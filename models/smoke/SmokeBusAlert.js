const mongoose = require("mongoose");

// "Tell me when bus 143 is 3 minutes away": one notification, then it's gone.
// Holds only what sending it needs; MongoDB deletes it after `expires` anyway.
const smokeBusAlertSchema = new mongoose.Schema(
  {
    device: { type: String, required: true }, // hashed id
    stop: { type: String, required: true },
    stopName: { type: String, default: "" },
    no: { type: String, required: true },
    minutes: { type: Number, required: true },
    lang: { type: String, default: "en" },
    target: { type: Date, required: true }, // when that bus was last expected
    subscription: {
      endpoint: { type: String, required: true },
      keys: { p256dh: { type: String, required: true }, auth: { type: String, required: true } },
    },
    expires: { type: Date, required: true, expires: 0 },
  },
  { versionKey: false, collection: "smokebusalerts" }
);
smokeBusAlertSchema.index({ device: 1, stop: 1, no: 1 }, { unique: true });

module.exports = mongoose.model("SmokeBusAlert", smokeBusAlertSchema);
