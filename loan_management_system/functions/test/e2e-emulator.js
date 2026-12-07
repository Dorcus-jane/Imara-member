/* eslint-disable require-jsdoc */
// End-to-end check against the real Functions and Firestore emulators,
// including firestore.rules. Not part of `npm test`; run `npm run
// test:emulator` (needs Java and the emulator download).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const admin = require("firebase-admin");

// The functions emulator reads the webhook key from functions/.secret.local.
const secretFile = path.join(__dirname, "../.secret.local");
const keyLine = fs.existsSync(secretFile) && fs.readFileSync(secretFile, "utf8")
    .split(/\r?\n/).find((line) => line.startsWith("USSD_WEBHOOK_SECRET="));
if (!keyLine) {
  console.error("Add USSD_WEBHOOK_SECRET=... to functions/.secret.local");
  process.exit(1);
}

const PROJECT = "demo-imara";
const KEY = keyLine.split("=").slice(1).join("=").trim();
// --standalone: test standalone.js (the free-hosting version) instead of
// the Firebase function, started as its own server like on Vercel.
const STANDALONE = process.argv.includes("--standalone");
let FN = `http://127.0.0.1:5001/${PROJECT}/us-central1/ussdWebhook`;
const FS = `http://${process.env.FIRESTORE_EMULATOR_HOST}`;
const PHONE = "+256712345678";

admin.initializeApp({projectId: PROJECT});
const db = admin.firestore();
let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

async function post(body, {key = KEY, form = false, method = "POST"} = {}) {
  const url = new URL(FN);
  if (key !== null) url.searchParams.set("key", key);
  const response = await fetch(url, method === "GET" ? {} : {
    method,
    headers: {"content-type": form ?
      "application/x-www-form-urlencoded" : "application/json"},
    body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
  });
  return {status: response.status, text: (await response.text()).trim()};
}
let n = 0;
async function send(text, sessionId = `e2e-${++n}`) {
  const r = await post({sessionId, serviceCode: "*123#", phoneNumber: PHONE,
    text});
  assert.equal(r.status, 200, r.text);
  return r.text;
}

function unsignedToken(uid) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  return `${b64({alg: "none", typ: "JWT"})}.${b64({
    iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT,
    auth_time: now, iat: now, exp: now + 3600, sub: uid, user_id: uid,
    email: `${uid}@example.com`, email_verified: true,
    firebase: {sign_in_provider: "password", identities: {}},
  })}.`;
}
async function clientWrite(uid, docPath, fields) {
  const [collection, id] = docPath.split("/");
  const response = await fetch(`${FS}/v1/projects/${PROJECT}/databases/` +
    `(default)/documents/${collection}?documentId=${id}`, {
    method: "POST",
    headers: {"authorization": `Bearer ${unsignedToken(uid)}`,
      "content-type": "application/json"},
    body: JSON.stringify({fields: Object.fromEntries(Object.entries(fields)
        .map(([k, v]) => [k, typeof v === "number" ?
          {integerValue: String(v)} : {stringValue: v}]))}),
  });
  return response.status;
}
async function clientRead(uid, docPath) {
  const response = await fetch(`${FS}/v1/projects/${PROJECT}/databases/` +
    `(default)/documents/${docPath}`,
  {headers: {authorization: `Bearer ${unsignedToken(uid)}`}});
  return response.status;
}

async function startStandalone() {
  const {spawn} = require("node:child_process");
  const port = 5070;
  const env = {...process.env, PORT: String(port), GCLOUD_PROJECT: PROJECT,
    USSD_WEBHOOK_SECRET: KEY};
  delete env.USSD_MOMO_API_URL;
  const child = spawn(process.execPath,
      [path.join(__dirname, "../standalone.js")],
      {env, stdio: ["ignore", "pipe", "inherit"]});
  process.on("exit", () => child.kill());
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (data) => {
      if (String(data).includes("listening")) resolve();
    });
    child.on("exit", (code) =>
      reject(new Error(`standalone.js exited with code ${code}`)));
  });
  return `http://127.0.0.1:${port}/api/ussd`;
}

(async () => {
  if (STANDALONE) {
    FN = await startStandalone();
    console.log(`Testing standalone.js at ${FN}`);
  }
  await db.doc("admins/admin1").set({});
  await db.doc("members/m1").set({name: "Grace Nakato", memberNo: "IM-001",
    phone: PHONE, email: "grace@example.com", loanLimit: 500000});
  await db.doc("users/u1").set({memberId: "m1", memberNo: "IM-001",
    name: "Grace Nakato", email: "grace@example.com", phone: PHONE});
  await db.doc("deposits/d1").set({memberId: "m1", userId: null,
    amount: 150000, status: "confirmed",
    createdAt: admin.firestore.FieldValue.serverTimestamp()});

  console.log("Webhook security");
  await check("no key -> 403", async () => {
    assert.equal((await post({sessionId: "x", phoneNumber: PHONE, text: ""},
        {key: null})).status, 403);
  });
  await check("wrong key -> 403", async () => {
    assert.equal((await post({sessionId: "x", phoneNumber: PHONE, text: ""},
        {key: "nope"})).status, 403);
  });
  await check("GET -> 405", async () => {
    assert.equal((await post(null, {method: "GET"})).status, 405);
  });
  // CORS is covered by test/cors.test.js: the emulator allows every origin.

  console.log("USSD sessions (Africa's Talking form posts)");
  await check("first dial asks for a new PIN", async () => {
    const r = await post({sessionId: "f1", serviceCode: "*123#",
      phoneNumber: PHONE, text: ""}, {form: true});
    assert.equal(r.status, 200);
    assert.match(r.text, /^CON .*First-Time PIN Setup/s);
  });
  await check("PIN setup", async () => {
    assert.match(await send("1234*1234"), /Your USSD PIN is set/);
    const pin = (await db.doc("ussdPins/m1").get()).data();
    assert.match(pin.pinHash, /^scrypt\$/);
    assert.equal((await db.doc("users/u1").get()).data().pinHash, undefined);
  });
  await check("menu", async () => {
    const menu = await send("");
    assert.match(menu, /^CON Welcome to Imara SACCO, Grace/);
    assert.ok(menu.length - 4 <= 160);
  });
  await check("balance", async () => {
    assert.match(await send("1*1234"),
        /Savings: UGX 150000\. Active Loan: UGX 0\. Loan Limit: UGX 500000/);
  });
  await check("crafted PIN change without the PIN is refused", async () => {
    assert.match(await send("5*0000*9999*9999"), /Incorrect PIN/);
    assert.match(await send("1*9999"), /Incorrect PIN/);
    assert.match(await send("1*1234"), /Savings/);
  });
  await check("proper PIN change works", async () => {
    assert.match(await send("5*1234*5678*5678"), /updated successfully/);
    assert.match(await send("1*5678"), /Savings/);
  });
  await check("3 simultaneous loan requests -> exactly 1 loan", async () => {
    const results = await Promise.all([1, 2, 3].map(() =>
      send("3*300000*1*5678")));
    const loans = await db.collection("loans")
        .where("memberId", "==", "m1").get();
    assert.equal(loans.size, 1, results.join(" | "));
    assert.equal(loans.docs[0].data().status, "pending");
    assert.equal(loans.docs[0].data().userId, "u1");
  });
  await check("second request while pending is refused", async () => {
    assert.match(await send("3"), /awaiting approval/);
  });
  await check("deposit is reported for the SACCO to confirm", async () => {
    assert.match(await send("2*50000*MP555001*1*5678"), /sent to the SACCO/);
    assert.match(await send("2*50000*mp555001*1*5678"), /already reported/);
    const deposits = await db.collection("deposits")
        .where("source", "==", "USSD").get();
    assert.equal(deposits.size, 1);
    assert.equal(deposits.docs[0].data().paymentStatus, "reported");
    assert.equal(deposits.docs[0].data().reference, "MP555001");
    assert.equal(deposits.docs[0].data().status, "pending");
  });

  console.log("Firestore security rules");
  await check("admin cannot save a member phone with spaces", async () => {
    assert.equal(await clientWrite("admin1", "members/m5", {name: "A",
      memberNo: "IM-5", phone: "+256 701 234 567", email: "a@x.ug",
      loanLimit: 0}), 403);
  });
  await check("admin can save a member phone as +2567XXXXXXXX", async () => {
    assert.equal(await clientWrite("admin1", "members/m6", {name: "B",
      memberNo: "IM-6", phone: "+256701234567", email: "b@x.ug",
      loanLimit: 0}), 200);
  });
  await check("non-admin cannot create members", async () => {
    assert.equal(await clientWrite("u1", "members/m7", {name: "C",
      memberNo: "IM-7", phone: "+256701234568", email: "c@x.ug",
      loanLimit: 0}), 403);
  });
  await check("nobody can read ussdPins from an app", async () => {
    assert.equal(await clientRead("admin1", "ussdPins/m1"), 403);
    assert.equal(await clientRead("u1", "ussdPins/m1"), 403);
  });

  console.log(`\nE2E PASSED: ${passed} checks`);
  process.exit(0);
})().catch((error) => {
  console.error("\nE2E FAILED:", error.message);
  process.exit(1);
});
