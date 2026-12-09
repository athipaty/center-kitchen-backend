// Run: node tools/embervale-anticheat/google-test.js (no database and no Google needed)
// Google sign-in routes with a stand-in for Google's check and an in-memory accounts collection
const root = require("path").join(__dirname, "../../") + "/";
const docs = [];
const match = (d, q) => Object.entries(q).every(([k, v]) => String(d[k]) === String(v));
const dupe = (o) => docs.some((d) => d.username === o.username || (o.googleSub && d.googleSub === o.googleSub));
const Account = {
  docs,
  findOne: async (q) => docs.find((d) => match(d, q)) || null,
  exists: async (q) => (docs.some((d) => match(d, q)) ? { _id: 1 } : null),
  create: async (o) => { if (dupe(o)) throw Object.assign(new Error("dup"), { code: 11000 }); const d = { ...o, _id: "id" + docs.length }; docs.push(d); return d; },
  updateOne: async (q, u) => { const d = docs.find((x) => match(x, q)); if (!d) return { matchedCount: 0 };
    if (u.$set.googleSub && docs.some((x) => x !== d && x.googleSub === u.$set.googleSub)) throw Object.assign(new Error("dup"), { code: 11000 });
    Object.assign(d, u.$set); return { matchedCount: 1 }; },
  deleteOne: async (q) => { const i = docs.findIndex((d) => match(d, q)); if (i >= 0) docs.splice(i, 1); },
};
const Module = require("module"); const orig = Module._load;
Module._load = function (r, ...a) {
  if (/EmberAccount$/.test(r)) return Account;
  if (/EmberGuild$/.test(r)) return { find: async () => [] };
  if (/EmberMarket$/.test(r)) return { EmberListing: { deleteMany: async () => {} }, EmberPurse: { deleteMany: async () => {} } };
  return orig.call(this, r, ...a);
};
const express = require(root + "node_modules/express");
const { googleRouter } = require(root + "routes/embervale/google.js");
const { signEmbervaleToken, verifyEmbervaleToken } = require(root + "utils/embervaleAuth.js");
// a fake Google: "good-<sub>-xxxxxxxxxxxxxxxxxxxx" is a valid credential for that Google account
const verify = async (c) => { const m = /^good-(\w+)-/.exec(c); if (!m) throw new Error("bad"); return { sub: m[1] }; };
const cred = (sub) => `good-${sub}-xxxxxxxxxxxxxxxxxxxx`;
const session = (a) => ({ token: signEmbervaleToken({ id: String(a._id), username: a.username }), username: a.username });
const app = express(); app.use(express.json());
app.use(googleRouter({ authLimiter: (q, s, n) => n(), session, USERNAME_RE: /^[a-z0-9_]{3,16}$/, verify }));
const srv = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + srv.address().port;
  const call = async (m, p, body, token) => { const r = await fetch(base + p, { method: m, headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) }, body: body && JSON.stringify(body) });
    return { status: r.status, j: await r.json() }; };
  let ok = 0, bad = 0; const t = (c, msg) => { console.log((c ? "✓ " : "✗ ") + msg); c ? ok++ : bad++; };
  try {
    delete process.env.EMBERVALE_GOOGLE_CLIENT_ID;
    t((await call("GET", "/google-config")).j.clientId === null, "with no client ID set, the game is told Google sign-in is off");
    process.env.EMBERVALE_GOOGLE_CLIENT_ID = "123-abc.apps.googleusercontent.com, 456-android.apps.googleusercontent.com";
    t((await call("GET", "/google-config")).j.clientId === "123-abc.apps.googleusercontent.com", "with it set, the first client ID is handed to the game");
    let r = await call("POST", "/google", { credential: "forged-credential-xxxxxxxx" });
    t(r.status === 401 && !docs.length, "a credential Google does not vouch for is refused");
    r = await call("POST", "/google", { credential: cred("g1") });
    t(r.status === 200 && r.j.needName && !docs.length, "a new Google player is asked to choose a username first");
    r = await call("POST", "/google", { credential: cred("g1"), username: "No Spaces!" });
    t(r.status === 400 && !docs.length, "a bad username is refused");
    docs.push({ _id: "old", username: "anna", passwordHash: "hash" });
    r = await call("POST", "/google", { credential: cred("g1"), username: "anna" });
    t(r.status === 409, "a taken username is refused");
    r = await call("POST", "/google", { credential: cred("g1"), username: "Lyra_9" });
    t(r.status === 201 && r.j.username === "lyra_9" && verifyEmbervaleToken(r.j.token).username === "lyra_9", "a free username makes the account and logs in");
    const made = docs.find((d) => d.username === "lyra_9");
    t(made && made.googleSub === "g1" && made.passwordHash === "" && Object.keys(made).every((k) => !/mail|name$|pic/i.test(k) || k === "username"), "only the Google id is kept (no email, no password)");
    r = await call("POST", "/google", { credential: cred("g1") });
    t(r.status === 200 && r.j.username === "lyra_9" && r.j.token, "the next time, the same Google account logs straight in");
    r = await call("POST", "/google", { credential: cred("g1"), username: "other" });
    t(r.j.username === "lyra_9" && docs.length === 2, "and cannot make a second account");
    // linking an existing password account
    const annaTok = session(docs[0]).token;
    r = await call("POST", "/google/link", { credential: cred("g1") }, annaTok);
    t(r.status === 409 && !docs[0].googleSub, "a Google account already used by another game account cannot be linked");
    r = await call("POST", "/google/link", { credential: cred("g2") });
    t(r.status === 401, "linking needs a login");
    r = await call("POST", "/google/link", { credential: cred("g2") }, annaTok);
    t(r.status === 200 && docs[0].googleSub === "g2", "a password account can be linked to Google");
    r = await call("POST", "/google", { credential: cred("g2") });
    t(r.j.username === "anna", "and then signs in with Google too");
    // deleting
    r = await call("POST", "/google/delete", { credential: cred("g1") });
    t(r.status === 400 && docs.length === 2, "deleting needs DELETE typed");
    r = await call("POST", "/google/delete", { credential: "forged-credential-xxxxxxxx", confirm: "DELETE" });
    t(r.status === 401 && docs.length === 2, "and a real Google sign-in");
    r = await call("POST", "/google/delete", { credential: cred("g9"), confirm: "DELETE" });
    t(r.status === 404, "a Google account with no game account deletes nothing");
    r = await call("POST", "/google/delete", { credential: cred("g1"), confirm: "DELETE" });
    t(r.status === 200 && r.j.username === "lyra_9" && docs.length === 1 && docs[0].username === "anna", "a Google account deletes only its own game account");
  } catch (e) { console.error(e); bad++; }
  console.log(`\n${ok} passed, ${bad} failed`); srv.close(); process.exit(bad ? 1 : 0);
});
