/* eslint-disable require-jsdoc */
// SMS endpoints (sms.js lists the Africa's Talking settings):
//   POST /api/notify          the admin portal, after deciding a loan. Needs
//                             the admin's Firebase ID token:
//                             Authorization: Bearer <token>
//                             body {"type": "loan_decision", "loanId": "..."}
//   GET  /api/sms-reminders   Vercel cron, once a day (vercel.json). Needs
//                             Authorization: Bearer <CRON_SECRET>
const crypto = require("node:crypto");
const {
  initFirebase, allowOrigin, readBody, sendJson,
} = require("./serverUtils");

initFirebase();
const {getAuth} = require("firebase-admin/auth");
const {getFirestore} = require("firebase-admin/firestore");
const sms = require("./sms");

function bearer(req) {
  const match = /^Bearer (.+)$/.exec(String(req.headers.authorization || ""));
  return match ? match[1].trim() : "";
}

function sameSecret(provided, secret) {
  if (!provided || !secret) {
    return false;
  }
  const digest = (value) => crypto.createHash("sha256").update(value).digest();
  return crypto.timingSafeEqual(digest(provided), digest(secret));
}

async function parseJson(req) {
  const raw = await readBody(req);
  if (raw === undefined) {
    return typeof req.body === "object" && req.body ? req.body :
      JSON.parse(String(req.body || "{}"));
  }
  return JSON.parse(raw.toString("utf8") || "{}");
}

// Only signed-in SACCO admins (admins/{uid} exists) may trigger an SMS.
async function adminUid(req) {
  const token = bearer(req);
  if (!token) {
    return "";
  }
  try {
    const {uid} = await getAuth().verifyIdToken(token);
    const admin = await getFirestore().collection("admins").doc(uid).get();
    return admin.exists ? uid : "";
  } catch (error) {
    return "";
  }
}

async function handleNotify(req, res) {
  const allowed = allowOrigin(req, res);
  if (req.method === "OPTIONS") {
    if (allowed) {
      res.setHeader("Access-Control-Allow-Methods", "POST");
      res.setHeader("Access-Control-Allow-Headers",
          "Authorization, Content-Type");
      res.setHeader("Access-Control-Max-Age", "3600");
    }
    res.statusCode = 204;
    res.end();
    return;
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return sendJson(res, 405, {error: "POST requests only"});
  }
  if (!(await adminUid(req))) {
    return sendJson(res, 403, {error: "Admins only"});
  }
  let body;
  try {
    body = await parseJson(req);
  } catch (error) {
    return sendJson(res, error.status || 400, {error: "Invalid request"});
  }
  if (body.type !== "loan_decision" || typeof body.loanId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(body.loanId)) {
    return sendJson(res, 400, {error: "Invalid request"});
  }
  try {
    const result = await sms.notifyLoanDecision(getFirestore(), body.loanId);
    return sendJson(res, 200, result);
  } catch (error) {
    console.error("SMS notify failed", error.message);
    return sendJson(res, 500, {status: "failed", detail: "Server error"});
  }
}

async function handleReminders(req, res) {
  if (!sameSecret(bearer(req), process.env.CRON_SECRET)) {
    return sendJson(res, 401, {error: "Unauthorized"});
  }
  try {
    const summary = await sms.sendDueReminders(getFirestore());
    console.log("SMS reminders", JSON.stringify(summary));
    return sendJson(res, 200, summary);
  } catch (error) {
    console.error("SMS reminders failed", error.message);
    return sendJson(res, 500, {error: "Server error"});
  }
}

module.exports = {handleNotify, handleReminders};
