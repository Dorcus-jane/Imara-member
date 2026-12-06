/* eslint-disable require-jsdoc */
// standalone.js: the USSD webhook served by a plain Node server (as on
// Vercel or Render) instead of Cloud Functions. Firestore is the in-memory
// fake; the HTTP handling is real.
const {test, before, after, beforeEach} = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const Module = require("node:module");
const {createFakeFirestore} = require("./fakeFirestore");

const SECRET = "standalone-secret";
const PHONE = "+256712345678";
const KEY_JSON = JSON.stringify({project_id: "demo", client_email: "x@y"});
const fake = createFakeFirestore();
const apps = [];
const calls = {credential: null};

const mocks = {
  "firebase-admin/app": {
    getApps: () => apps,
    initializeApp(options) {
      calls.credential = options.credential;
      const app = {};
      apps.push(app);
      return app;
    },
    cert: (json) => ({cert: json}),
  },
  "firebase-admin/firestore": fake.firestoreModule,
  "firebase-functions/logger": {error() {}, warn() {}},
};

let server;
let url;

before(async () => {
  process.env.FIREBASE_SERVICE_ACCOUNT = KEY_JSON;
  process.env.USSD_ALLOWED_ORIGINS = "https://admin.example, https://other.example";
  const originalLoad = Module._load;
  Module._load = function(request, ...rest) {
    return Object.prototype.hasOwnProperty.call(mocks, request) ?
      mocks[request] : originalLoad.call(this, request, ...rest);
  };
  let handle;
  try {
    handle = require("../api/ussd");
  } finally {
    Module._load = originalLoad;
  }
  server = http.createServer(handle);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${server.address().port}/api/ussd`;
});

after(() => server.close());

beforeEach(() => {
  fake.reset();
  process.env.USSD_WEBHOOK_SECRET = SECRET;
  fake.seed("members", "m1", {name: "Grace Nakato", memberNo: "IM-001",
    phone: PHONE, email: "grace@example.com", loanLimit: 500000});
});

// Africa's Talking posts form fields and puts our key in the URL.
async function dial(text, {key = SECRET, sessionId = "s1",
  phoneNumber = PHONE, method = "POST", body} = {}) {
  const target = new URL(url);
  if (key !== null) target.searchParams.set("key", key);
  const response = await fetch(target, method === "GET" ? {} : {
    method,
    headers: {"content-type": "application/x-www-form-urlencoded"},
    body: body !== undefined ? body : new URLSearchParams({sessionId,
      serviceCode: "*123#", phoneNumber, text}).toString(),
  });
  return {status: response.status, text: await response.text(),
    type: response.headers.get("content-type")};
}

test("uses the service account key from FIREBASE_SERVICE_ACCOUNT", () => {
  assert.deepEqual(calls.credential, {cert: JSON.parse(KEY_JSON)});
});

test("full session over HTTP: PIN setup, menu, balance", async () => {
  const first = await dial("");
  assert.equal(first.status, 200);
  assert.equal(first.type, "text/plain; charset=utf-8");
  assert.match(first.text, /^CON .*First-Time PIN Setup/s);
  assert.match((await dial("1234*1234")).text, /^END .*PIN is set/s);
  assert.match((await dial("", {sessionId: "s2"})).text,
      /^CON Welcome to Imara SACCO, Grace/);
  assert.match((await dial("1*1234", {sessionId: "s3"})).text,
      /^END Savings: UGX 0\. Active Loan: UGX 0\. Loan Limit: UGX 500000/);
});

test("JSON bodies work too", async () => {
  const response = await fetch(`${url}?key=${SECRET}`, {
    method: "POST",
    headers: {"content-type": "application/json"},
    body: JSON.stringify({sessionId: "j1", phoneNumber: PHONE, text: ""}),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /First-Time PIN Setup/);
});

test("refuses a missing or wrong key", async () => {
  assert.equal((await dial("", {key: null})).status, 403);
  const wrong = await dial("", {key: "nope"});
  assert.equal(wrong.status, 403);
  assert.equal(wrong.text, "END Unauthorized.");
});

test("GET is refused with Allow: POST", async () => {
  const response = await fetch(`${url}?key=${SECRET}`);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "POST");
});

test("oversized bodies are refused", async () => {
  const big = await dial("", {body: "text=" + "1".repeat(20000)});
  assert.equal(big.status, 413);
});

test("unknown numbers are told they are not registered", async () => {
  const r = await dial("", {phoneNumber: "+256700000001"});
  assert.equal(r.status, 200);
  assert.match(r.text, /^END .*not registered/is);
});

test("browsers may call only from allowed pages", async () => {
  for (const origin of ["https://admin.example", "https://other.example",
    "http://localhost:5173"]) {
    const preflight = await fetch(url, {method: "OPTIONS", headers: {
      "origin": origin, "access-control-request-method": "POST",
      "access-control-request-headers": "content-type"}});
    assert.equal(preflight.status, 204, origin);
    assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
    assert.equal(preflight.headers.get("access-control-allow-methods"), "POST");
    assert.match(preflight.headers.get("access-control-allow-headers"),
        /content-type/i);
  }
  const allowed = await fetch(`${url}?key=${SECRET}`, {method: "POST",
    headers: {"origin": "https://admin.example",
      "content-type": "application/json"},
    body: JSON.stringify({sessionId: "c1", phoneNumber: PHONE, text: ""})});
  assert.equal(allowed.headers.get("access-control-allow-origin"),
      "https://admin.example");
  assert.match(await allowed.text(), /First-Time PIN Setup/);

  for (const origin of ["https://evil.example", "https://admin.example.evil"]) {
    const preflight = await fetch(url, {method: "OPTIONS", headers: {
      "origin": origin, "access-control-request-method": "POST"}});
    assert.equal(preflight.headers.get("access-control-allow-origin"), null);
    const post = await fetch(`${url}?key=${SECRET}`, {method: "POST",
      headers: {"origin": origin, "content-type": "application/json"},
      body: JSON.stringify({sessionId: "c2", phoneNumber: PHONE, text: ""})});
    assert.equal(post.headers.get("access-control-allow-origin"), null);
  }
});
