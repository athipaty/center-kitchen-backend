const mongoose = require("mongoose");

// Players who offered to test the Android app on Google Play (routes/embervale/testers.js, game js/testers.js).
// Only admins (EMBERVALE_ADMINS) can read the list. Stored in "ember_testers".
const emberTesterSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true }, // the Google account email, lower case
    name: { type: String, default: "" },                    // the hero or account name they gave
    user: { type: String, default: "" },                    // the logged-in account, if any
    at: { type: Date, default: Date.now },
    added: { type: Date, default: null },                   // when an admin put the email in the Play Console (game v2.3.760)
  },
  { versionKey: false }
);

module.exports = mongoose.model("EmberTester", emberTesterSchema, "ember_testers");
