// Shared by the endpoints hosted outside Cloud Functions (standalone.js,
// notify.js): Firebase setup, CORS and request bodies.
const {initializeApp, getApps, cert} = require("firebase-admin/app");

const MAX_BODY_BYTES = 16 * 1024;
// Local dev servers (the USSD simulator) may always call from a browser.
const LOCAL_ORIGINS = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

/**
 * Starts the Firebase Admin SDK once. Without FIREBASE_SERVICE_ACCOUNT it
 * uses the emulators or Google Cloud's own credentials.
 */
function initFirebase() {
  if (getApps().length === 0) {
    const key = process.env.FIREBASE_SERVICE_ACCOUNT;
    initializeApp(key ? {credential: cert(JSON.parse(key))} : {});
  }
}

/**
 * Adds CORS headers when the calling page is allowed: USSD_ALLOWED_ORIGINS
 * (comma separated, e.g. the admin portal) or a local dev server.
 * @param {object} req The request.
 * @param {object} res The response.
 * @return {boolean} Whether the origin is allowed.
 */
function allowOrigin(req, res) {
  res.setHeader("Vary", "Origin");
  const origin = req.headers.origin;
  const allowed = String(process.env.USSD_ALLOWED_ORIGINS || "")
      .split(",").map((item) => item.trim()).filter(Boolean);
  if (!origin || !(allowed.includes(origin) || LOCAL_ORIGINS.test(origin))) {
    return false;
  }
  res.setHeader("Access-Control-Allow-Origin", origin);
  return true;
}

/**
 * Reads the request body, unless the host (Vercel) has already parsed it.
 * @param {object} req The request.
 * @return {Promise<Buffer|undefined>} The raw body, or undefined if parsed.
 */
function readBody(req) {
  if (req.body !== undefined) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const onData = (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // Stop keeping it, but let the rest drain so the 413 reply arrives.
        req.off("data", onData);
        req.resume();
        reject(Object.assign(new Error("Body too large"), {status: 413}));
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * Sends a JSON reply.
 * @param {object} res The response.
 * @param {number} status HTTP status.
 * @param {object} body Reply body.
 */
function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

module.exports = {
  initFirebase, allowOrigin, readBody, sendJson, LOCAL_ORIGINS,
};
