// Runs the USSD webhook outside Cloud Functions, so it can be hosted for free
// while the Firebase project stays on the Spark plan (Cloud Functions needs
// the paid Blaze plan). The USSD code is the same as in the Firebase function
// (ussd.js); only the setup differs. Environment variables:
//   FIREBASE_SERVICE_ACCOUNT  service account key, the whole JSON file
//                             (Firebase console > Project settings >
//                             Service accounts > Generate new private key)
//   USSD_WEBHOOK_SECRET       the ?key= value in the Africa's Talking URL
//   USSD_MOMO_API_URL, USSD_MOMO_API_TOKEN  Mobile Money gateway (optional)
//   USSD_ALLOWED_ORIGINS      web pages that may call it from a browser, comma
//                             separated (e.g. the admin site's USSD simulator)
// api/ussd.js serves it on Vercel. `node standalone.js` runs it as an
// ordinary server on PORT (default 8080) for any other host.
const http = require("node:http");
const {initializeApp, getApps, cert} = require("firebase-admin/app");

const MAX_BODY_BYTES = 16 * 1024;

if (getApps().length === 0) {
  const key = process.env.FIREBASE_SERVICE_ACCOUNT;
  // Without a key: the Firestore emulator or Google Cloud's own credentials.
  initializeApp(key ? {credential: cert(JSON.parse(key))} : {});
}
const {handleUssdRequest, LOCAL_ORIGINS} = require("./ussd");

// Africa's Talking is not a browser and needs none of this. Browsers may only
// call from these pages; every request still needs the webhook key.
const allowedOrigins = String(process.env.USSD_ALLOWED_ORIGINS || "")
    .split(",").map((origin) => origin.trim()).filter(Boolean);

/**
 * Adds CORS headers when the calling page is allowed.
 * @param {http.IncomingMessage} req The request.
 * @param {http.ServerResponse} res The response.
 * @return {boolean} Whether the origin is allowed.
 */
function allowOrigin(req, res) {
  res.setHeader("Vary", "Origin");
  const origin = req.headers.origin;
  if (!origin ||
      !(allowedOrigins.includes(origin) || LOCAL_ORIGINS.test(origin))) {
    return false;
  }
  res.setHeader("Access-Control-Allow-Origin", origin);
  return true;
}

/**
 * Reads the request body, unless the host (Vercel) has already parsed it.
 * @param {http.IncomingMessage} req The request.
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
 * Gives ussd.js the small part of the Express API it uses.
 * @param {http.IncomingMessage} req The request.
 * @param {http.ServerResponse} res The response.
 * @return {Promise<void>}
 */
async function handle(req, res) {
  const allowed = allowOrigin(req, res);
  if (req.method === "OPTIONS") {
    if (allowed) {
      res.setHeader("Access-Control-Allow-Methods", "POST");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Access-Control-Max-Age", "3600");
    }
    res.statusCode = 204;
    res.end();
    return;
  }
  let rawBody;
  try {
    rawBody = await readBody(req);
  } catch (error) {
    res.statusCode = error.status || 400;
    res.setHeader("Connection", "close");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("END Invalid request.");
    return;
  }
  const url = new URL(req.url || "/", "http://localhost");
  const request = {
    method: req.method,
    headers: req.headers,
    query: Object.fromEntries(url.searchParams),
    body: rawBody === undefined ? req.body : rawBody,
    rawBody,
    get: (name) => req.headers[String(name).toLowerCase()],
  };
  const response = {
    set(name, value) {
      res.setHeader(name, value);
      return response;
    },
    status(code) {
      res.statusCode = code;
      return response;
    },
    type(value) {
      res.setHeader("Content-Type", `${value}; charset=utf-8`);
      return response;
    },
    send(text) {
      res.end(text);
      return response;
    },
  };
  await handleUssdRequest(request, response);
}

module.exports = handle;

if (require.main === module) {
  const port = Number(process.env.PORT || 8080);
  http.createServer(handle).listen(port, () => {
    console.log(`USSD webhook listening on port ${port}`);
  });
}
