/* eslint-disable require-jsdoc */
// The SMS endpoints (notify.js): who may call them.
const {test, beforeEach} = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const Module = require("node:module");
const {createFakeFirestore} = require("./fakeFirestore");

const fake = createFakeFirestore();
const tokens = {"admin-token": "admin1", "member-token": "u1"};
const mocks = {
  "firebase-admin/app": {getApps: () => [{}], initializeApp() {}, cert() {}},
  "firebase-admin/firestore": fake.firestoreModule,
  "firebase-admin/auth": {getAuth: () => ({
    verifyIdToken: async (token) => {
      if (!tokens[token]) throw new Error("bad token");
      return {uid: tokens[token]};
    },
  })},
};
const originalLoad = Module._load;
Module._load = function(request, ...rest) {
  return Object.prototype.hasOwnProperty.call(mocks, request) ?
    mocks[request] : originalLoad.call(this, request, ...rest);
};
const {handleNotify, handleReminders} = require("../notify");
Module._load = originalLoad;

const ORIGIN = "https://wallet-application-1bd18.web.app";
let server;
let base;

beforeEach(async () => {
  fake.reset();
  delete process.env.AT_API_KEY;
  process.env.CRON_SECRET = "cron-secret-for-tests";
  process.env.USSD_ALLOWED_ORIGINS = ORIGIN;
  fake.seed("admins", "admin1", {name: "Admin"});
  fake.seed("members", "m1", {phone: "+256712345678"});
  fake.seed("loans", "l1", {memberId: "m1", amount: 1000,
    status: "rejected"});
  if (!server) {
    server = http.createServer((req, res) => (req.url.startsWith("/api/sms") ?
      handleReminders(req, res) : handleNotify(req, res)));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    server.unref();
    base = `http://127.0.0.1:${server.address().port}`;
  }
});

async function notify(body, token, extra = {}) {
  const response = await fetch(`${base}/api/notify`, {
    method: "POST",
    headers: {"content-type": "application/json",
      ...(token ? {authorization: `Bearer ${token}`} : {}), ...extra},
    body: JSON.stringify(body),
  });
  return {status: response.status, body: await response.json()};
}

test("only admins can trigger a loan SMS", async () => {
  const body = {type: "loan_decision", loanId: "l1"};
  assert.equal((await notify(body)).status, 403);
  assert.equal((await notify(body, "forged")).status, 403);
  assert.equal((await notify(body, "member-token")).status, 403);
  const ok = await notify(body, "admin-token");
  assert.equal(ok.status, 200);
  // Africa's Talking is not set up in this test.
  assert.deepEqual(ok.body, {status: "skipped", detail: "SMS is not set up"});
});

test("loan SMS requests are validated", async () => {
  assert.equal((await notify({type: "other", loanId: "l1"},
      "admin-token")).status, 400);
  assert.equal((await notify({type: "loan_decision", loanId: "../x"},
      "admin-token")).status, 400);
  const response = await fetch(`${base}/api/notify`);
  assert.equal(response.status, 405);
});

test("the admin portal may call it from the browser", async () => {
  const response = await fetch(`${base}/api/notify`, {method: "OPTIONS",
    headers: {origin: ORIGIN}});
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
  assert.match(response.headers.get("access-control-allow-headers"),
      /Authorization/);
  const other = await fetch(`${base}/api/notify`, {method: "OPTIONS",
    headers: {origin: "https://evil.example"}});
  assert.equal(other.headers.get("access-control-allow-origin"), null);
});

test("reminders need the cron secret", async () => {
  assert.equal((await fetch(`${base}/api/sms-reminders`)).status, 401);
  assert.equal((await fetch(`${base}/api/sms-reminders`, {headers:
    {authorization: "Bearer wrong"}})).status, 401);
  const response = await fetch(`${base}/api/sms-reminders`, {headers:
    {authorization: "Bearer cron-secret-for-tests"}});
  assert.equal(response.status, 200);
  const summary = await response.json();
  assert.equal(summary.loans, 0);
});

test("reminders are refused when no cron secret is set", async () => {
  delete process.env.CRON_SECRET;
  assert.equal((await fetch(`${base}/api/sms-reminders`, {headers:
    {authorization: "Bearer "}})).status, 401);
});
