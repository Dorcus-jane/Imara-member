/* eslint-disable require-jsdoc */
// Runs the real firebase-functions onRequest wrapper (production settings) to
// check which browser origins may call the webhook. The Functions emulator
// cannot check this: it turns on the "enableCors" debug feature, which allows
// every origin.
const {test, before, after} = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const Module = require("node:module");

let server;
let url;

before(async () => {
  delete process.env.FIREBASE_DEBUG_FEATURES;
  const originalLoad = Module._load;
  Module._load = function(request, ...rest) {
    // Only Firestore is replaced; onRequest and its CORS handling are real.
    const stubs = {
      "firebase-admin/app": {getApps: () => [{}]},
      "firebase-admin/firestore": {getFirestore: () => ({})},
    };
    return stubs[request] || originalLoad.call(this, request, ...rest);
  };
  let ussdWebhook;
  try {
    ({ussdWebhook} = require("../index"));
  } finally {
    Module._load = originalLoad;
  }
  server = http.createServer((req, res) => ussdWebhook(req, res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${server.address().port}/`;
});

after(() => server.close());

async function preflight(origin) {
  const response = await fetch(url, {
    method: "OPTIONS",
    headers: {
      "origin": origin,
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
  return response.headers.get("access-control-allow-origin");
}

test("browsers on local dev servers may call the webhook", async () => {
  assert.equal(await preflight("http://localhost:5173"),
      "http://localhost:5173");
  assert.equal(await preflight("http://127.0.0.1:5000"),
      "http://127.0.0.1:5000");
});

test("browsers on any other site may not", async () => {
  for (const origin of ["https://evil.example", "http://localhost.evil.com",
    "https://wallet-application-1bd18.web.app"]) {
    assert.equal(await preflight(origin), null, origin);
  }
});
