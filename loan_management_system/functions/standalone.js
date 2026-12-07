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
// notify.js lists the SMS settings. api/ussd.js serves it on Vercel.
// `node standalone.js` runs it, and the SMS endpoints, as an ordinary server
// on PORT (default 8080) for any other host.
const http = require("node:http");
const {initFirebase, allowOrigin, readBody} = require("./serverUtils");

initFirebase();
const {handleUssdRequest} = require("./ussd");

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
  // The same paths as on Vercel; anything else is the USSD webhook.
  http.createServer((req, res) => {
    const path = new URL(req.url || "/", "http://localhost").pathname;
    if (path === "/api/notify") {
      return require("./notify").handleNotify(req, res);
    }
    if (path === "/api/sms-reminders") {
      return require("./notify").handleReminders(req, res);
    }
    return handle(req, res);
  }).listen(port, () => {
    console.log(`USSD webhook listening on port ${port}`);
  });
}
