// Removes one account for good: every character, the shared storage, its market listings and unclaimed sales, its Spire coins,
// and its guild place (an officer or the longest member leads on; an empty guild is removed).
// Used by POST /account/delete (password) and POST /google/delete (Google sign-in).
const EmberAccount = require("../../models/embervale/EmberAccount");

async function deleteAccountData(acct) {
  const username = acct.username;
  const EmberGuild = require("../../models/embervale/EmberGuild");
  const { EmberListing, EmberPurse } = require("../../models/embervale/EmberMarket");
  for (const g of await EmberGuild.find({ "members.u": username })) {
    g.members = g.members.filter((m) => m.u !== username);
    if (!g.members.length) { await EmberGuild.deleteOne({ _id: g._id }); continue; }
    if (!g.members.some((m) => m.rank === "leader")) (g.members.find((m) => m.rank === "officer") || g.members[0]).rank = "leader";
    await g.save();
  }
  await EmberListing.deleteMany({ seller: username });
  await EmberPurse.deleteMany({ seller: username });
  await require("../../models/embervale/EmberSpire").deleteOne({ acct: username }); // the Sigil Spire
  await EmberAccount.deleteOne({ _id: acct._id });
}

module.exports = { deleteAccountData };
