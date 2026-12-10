// Optional Google sign-in for Embervale (Sigilheart). Username + password accounts keep working as before.
//
//  GET  /google-config   { clientId } the game shows the Google button only when this is set (null = off)
//  POST /google          { credential }            -> a session, or { needName: true } for a new Google user
//                        { credential, username }  -> makes the new account with that username (201)
//  POST /google/link     (login) { credential }    -> lets an existing account also sign in with Google
//  POST /google/delete   { credential, confirm: "DELETE" } -> deletes the account linked to that Google account
//
// "credential" is the ID token Google's own button hands the game. The server checks it with Google's keys
// (signature, expiry, and that it was made for our client ID), so the game never sees a password or secret.
// Only the Google account's id ("sub") is kept: no email, name or picture.
//
// Set EMBERVALE_GOOGLE_CLIENT_ID on the server to the OAuth "Web application" client ID (it is public).
// More than one may be given, comma-separated; the first is the one the game uses.
const express = require("express");
const EmberAccount = require("../../models/embervale/EmberAccount");
const { requireEmbervaleAuth } = require("../../utils/embervaleAuth");
const { deleteAccountData } = require("./accountdelete");

const clientIds = () => String(process.env.EMBERVALE_GOOGLE_CLIENT_ID || "").split(",").map((s) => s.trim()).filter(Boolean);

let oauth = null;
async function verifyWithGoogle(credential) {
  const ids = clientIds();
  if (!ids.length) throw Object.assign(new Error("Google sign-in is not turned on"), { status: 503 });
  if (!oauth) { const { OAuth2Client } = require("google-auth-library"); oauth = new OAuth2Client(); }
  const ticket = await oauth.verifyIdToken({ idToken: credential, audience: ids });
  const p = ticket.getPayload() || {};
  if (!p.sub) throw new Error("no sub");
  return { sub: String(p.sub) };
}

function googleRouter({ authLimiter, session, USERNAME_RE, verify = verifyWithGoogle }) {
  const r = express.Router();

  // checks the credential; answers the request itself and returns null when it is not good
  async function check(req, res) {
    const credential = req.body?.credential;
    if (typeof credential !== "string" || credential.length < 20 || credential.length > 5000) {
      res.status(400).json({ error: "Google sign-in failed. Please try again." });
      return null;
    }
    try {
      return await verify(credential);
    } catch (e) {
      if (e && e.status === 503) res.status(503).json({ error: "Google sign-in is not available right now." });
      else res.status(401).json({ error: "Google sign-in failed or expired. Please try again." });
      return null;
    }
  }

  r.get("/google-config", (req, res) => res.json({ clientId: clientIds()[0] || null }));

  r.post("/google", authLimiter, async (req, res) => {
    let g = null;
    try {
      g = await check(req, res);
      if (!g) return;
      const acct = await EmberAccount.findOne({ googleSub: g.sub }, { username: 1 });
      if (acct) return res.json(session(acct));
      // a new player: the game asks them to choose a username, then sends it with the same credential
      if (req.body?.username === undefined) return res.json({ needName: true });
      const username = String(req.body.username).trim().toLowerCase();
      if (!USERNAME_RE.test(username)) return res.status(400).json({ error: "Username must be 3-16 letters, numbers or _" });
      if (await EmberAccount.exists({ username })) return res.status(409).json({ error: "That username is taken" });
      const made = await EmberAccount.create({ username, googleSub: g.sub, passwordHash: "" });
      require("./notify").newAccount(made.username, "google");
      res.status(201).json(session(made));
    } catch (err) {
      if (err?.code === 11000) {
        // two taps at once made the same Google account twice, or the username was just taken
        const again = g && (await EmberAccount.findOne({ googleSub: g.sub }, { username: 1 }).catch(() => null));
        if (again) return res.json(session(again));
        return res.status(409).json({ error: "That username is taken" });
      }
      res.status(500).json({ error: "Could not sign in with Google" });
    }
  });

  r.post("/google/link", requireEmbervaleAuth, authLimiter, async (req, res) => {
    try {
      const g = await check(req, res);
      if (!g) return;
      const other = await EmberAccount.findOne({ googleSub: g.sub }, { _id: 1 });
      if (other && String(other._id) !== String(req.ember.id))
        return res.status(409).json({ error: "This Google account is already used by another game account." });
      const done = await EmberAccount.updateOne({ _id: req.ember.id }, { $set: { googleSub: g.sub } });
      if (!done.matchedCount) return res.status(401).json({ error: "Account not found. Please log in again." });
      res.json({ ok: true, google: true });
    } catch (err) {
      if (err?.code === 11000) return res.status(409).json({ error: "This Google account is already used by another game account." });
      res.status(500).json({ error: "Could not connect Google" });
    }
  });

  r.post("/google/delete", authLimiter, async (req, res) => {
    try {
      if (req.body?.confirm !== "DELETE") return res.status(400).json({ error: "Type DELETE to confirm" });
      const g = await check(req, res);
      if (!g) return;
      const acct = await EmberAccount.findOne({ googleSub: g.sub }, { username: 1 });
      if (!acct) return res.status(404).json({ error: "No game account uses this Google account." });
      await deleteAccountData(acct);
      res.json({ ok: true, username: acct.username });
    } catch {
      res.status(500).json({ error: "Could not delete the account" });
    }
  });

  return r;
}

module.exports = { googleRouter, verifyWithGoogle };
