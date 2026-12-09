/* eslint-disable require-jsdoc */
const {test, beforeEach} = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const Module = require("node:module");
const {createFakeFirestore} = require("./fakeFirestore");

const SECRET = "test-webhook-secret";
const fake = createFakeFirestore();
const logs = [];

// Load the real ussd.js with Firebase replaced by the in-memory fake.
const mocks = {
  "firebase-admin/app": fake.appModule,
  "firebase-admin/firestore": fake.firestoreModule,
  "firebase-functions/logger": {
    error: (...args) => logs.push(args),
    warn: (...args) => logs.push(args),
  },
  "firebase-functions/params": {
    defineSecret: (name) => ({value: () => process.env[name] || ""}),
  },
};
const originalLoad = Module._load;
Module._load = function(request, ...rest) {
  return Object.prototype.hasOwnProperty.call(mocks, request) ?
    mocks[request] : originalLoad.call(this, request, ...rest);
};
const {
  handleUssdRequest: ussdWebhook, webhookOptions, LOCAL_ORIGINS,
} = require("../ussd");
Module._load = originalLoad;

const PHONE = "+256712345678";
let sessionCounter = 0;

beforeEach(() => {
  fake.reset();
  logs.length = 0;
  process.env.USSD_WEBHOOK_SECRET = SECRET;
  delete process.env.USSD_MOMO_API_URL;
  delete process.env.USSD_MOMO_API_TOKEN;
  delete process.env.FUNCTIONS_EMULATOR;
  fake.seed("members", "m1", {
    name: "Grace Nakato", memberNo: "IM-001", phone: PHONE,
    email: "grace@example.com", loanLimit: 500000,
  });
  fake.seed("users", "u1", {
    memberId: "m1", memberNo: "IM-001", name: "Grace Nakato",
    email: "grace@example.com", phone: PHONE,
  });
});

async function post(body, {key = SECRET, method = "POST", raw} = {}) {
  const response = {status: 0, text: "", headers: {}};
  const res = {
    status(code) {
      response.status = code;
      return res;
    },
    type() {
      return res;
    },
    set(name, value) {
      response.headers[name] = value;
      return res;
    },
    send(text) {
      response.text = text;
      return res;
    },
  };
  const req = {
    method,
    query: key === null ? {} : {key},
    body: raw ? Buffer.from(raw) : body,
    rawBody: raw ? Buffer.from(raw) : undefined,
    get: (name) => (name.toLowerCase() === "content-type" && raw ?
      "application/x-www-form-urlencoded" : "application/json"),
  };
  await ussdWebhook(req, res);
  return response;
}

function newSession() {
  sessionCounter += 1;
  return `ATUid_test_${sessionCounter}`;
}

// Sends one request, as the gateway does for each step of a session.
async function send(text, {phone = PHONE, sessionId = newSession()} = {}) {
  const response = await post({sessionId, serviceCode: "*123#",
    phoneNumber: phone, text});
  assert.equal(response.status, 200, response.text);
  return response.text;
}

// Plays a whole session step by step and returns every screen.
async function dial(steps, {phone = PHONE} = {}) {
  const sessionId = newSession();
  const screens = [await send("", {phone, sessionId})];
  let text = "";
  for (const step of steps) {
    text = text ? `${text}*${step}` : step;
    screens.push(await send(text, {phone, sessionId}));
  }
  return screens;
}

async function setPin(pin = "1234", phone = PHONE) {
  const screens = await dial([pin, pin], {phone});
  assert.match(screens.at(-1), /Your USSD PIN is set/);
}

// ---------- Webhook security (problem 2) ----------

test("rejects requests without the webhook key", async () => {
  const response = await post(
      {sessionId: "s", phoneNumber: PHONE, text: ""}, {key: null});
  assert.equal(response.status, 403);
  assert.equal(fake.all("ussdPins").length, 0);
});

test("rejects requests with a wrong key", async () => {
  const response = await post(
      {sessionId: "s", phoneNumber: PHONE, text: ""}, {key: "guess"});
  assert.equal(response.status, 403);
});

test("rejects every request when no webhook secret is configured", async () => {
  delete process.env.USSD_WEBHOOK_SECRET;
  const response = await post(
      {sessionId: "s", phoneNumber: PHONE, text: ""}, {key: ""});
  assert.equal(response.status, 403);
});

test("rejects non-POST requests", async () => {
  const response = await post({}, {method: "GET"});
  assert.equal(response.status, 405);
});

test("accepts Africa's Talking form-encoded requests", async () => {
  const raw = new URLSearchParams({sessionId: "s1", serviceCode: "*123#",
    phoneNumber: PHONE, text: ""}).toString();
  const response = await post(undefined, {raw});
  assert.equal(response.status, 200);
  assert.match(response.text, /^CON .*First-Time PIN Setup/s);
});

test("CORS allows only local dev origins", () => {
  assert.equal(webhookOptions.cors, LOCAL_ORIGINS);
  for (const origin of ["http://localhost:5173", "http://127.0.0.1:5000",
    "http://localhost"]) {
    assert.ok(LOCAL_ORIGINS.test(origin), origin);
  }
  for (const origin of ["https://evil.example", "http://localhost.evil.com",
    "http://evil.com/?localhost", "null"]) {
    assert.ok(!LOCAL_ORIGINS.test(origin), origin);
  }
});

// ---------- Finding the member (problems 3 and 4) ----------

test("finds the member whatever format the number is dialled in", async () => {
  for (const phone of ["+256712345678", "256712345678", "0712345678",
    "+256 712 345 678"]) {
    assert.match(await send("", {phone}), /First-Time PIN Setup/, phone);
  }
});

test("finds members saved in an older unspaced format", async () => {
  fake.seed("members", "m2", {name: "Peter Okello", memberNo: "IM-002",
    phone: "0701234567", loanLimit: 0});
  assert.match(await send("", {phone: "+256701234567"}),
      /First-Time PIN Setup/);
});

test("rejects unknown and invalid numbers", async () => {
  assert.match(await send("", {phone: "+256799999999"}), /not registered/);
  assert.match(await send("", {phone: "+15551234567"}),
      /Invalid phone number/);
});

test("works for a member with no mobile-app account", async () => {
  fake.seed("members", "m3", {name: "Sarah Achieng", memberNo: "IM-003",
    phone: "+256772000111", loanLimit: 200000});
  fake.seed("deposits", "d1", {memberId: "m3", userId: null,
    amount: 80000, status: "confirmed"});
  await setPin("4321", "+256772000111");
  const screens = await dial(["1", "4321"], {phone: "+256772000111"});
  assert.match(screens.at(-1), /Savings: UGX 80000\./);
  const loan = await dial(["3", "50000", "1", "4321"],
      {phone: "+256772000111"});
  assert.match(loan.at(-1), /has been received/);
  const [saved] = fake.all("loans");
  assert.equal(saved.memberId, "m3");
  assert.equal(saved.userId, null);
});

test("reports duplicated phone numbers instead of guessing", async () => {
  fake.seed("members", "m9", {name: "Copy", memberNo: "IM-009",
    phone: "0712345678"});
  assert.match(await send(""), /could not identify your account/);
});

// ---------- PINs ----------

test("first-time PIN setup stores only a hash, away from user records",
    async () => {
      assert.match((await dial(["1234", "9999"])).at(-1), /did not match/);
      await setPin("1234");
      const pin = fake.get("ussdPins", "m1");
      assert.match(pin.pinHash, /^scrypt\$/);
      assert.ok(!JSON.stringify(pin).includes("1234"));
      assert.equal(fake.get("users", "u1").pinHash, undefined);
      assert.equal(fake.get("members", "m1").pinHash, undefined);
      assert.match((await dial([])).at(-1), /^CON Welcome/);
    });

test("locks the PIN after five wrong attempts", async () => {
  await setPin("1234");
  for (let i = 0; i < 4; i++) {
    assert.match((await dial(["1", "0000"])).at(-1), /Incorrect PIN/);
  }
  assert.match((await dial(["1", "0000"])).at(-1), /locked/);
  assert.match((await dial(["1", "1234"])).at(-1), /locked/);
});

// ---------- Changing the PIN (problem 1) ----------

test("changes the PIN when the current PIN is right", async () => {
  await setPin("1234");
  const screens = await dial(["5", "1234", "5678", "5678"]);
  assert.match(screens.at(-1), /updated successfully/);
  assert.match((await dial(["1", "5678"])).at(-1), /Savings/);
  assert.match((await dial(["1", "1234"])).at(-1), /Incorrect PIN/);
});

test("a single crafted request cannot change the PIN without it",
    async () => {
      await setPin("1234");
      assert.match(await send("5*0000*9999*9999"), /Incorrect PIN/);
      assert.equal(fake.get("ussdPins", "m1").failedAttempts, 1);
      assert.match((await dial(["1", "9999"])).at(-1), /Incorrect PIN/);
      assert.match((await dial(["1", "1234"])).at(-1), /Savings/);
    });

test("does not change the PIN when the new PINs differ", async () => {
  await setPin("1234");
  assert.match(await send("5*1234*5678*8765"), /did not match/);
  assert.match((await dial(["1", "1234"])).at(-1), /Savings/);
});

// ---------- Quick loans (problem 6) ----------

test("creates a pending loan request", async () => {
  await setPin();
  const screens = await dial(["3", "200000", "2", "1234"]);
  assert.match(screens[1], /Available loan limit: UGX 500000/);
  assert.match(screens.at(-1), /UGX 200000 has been received/);
  // Nothing sends SMS or WhatsApp, so the screen must not promise one.
  assert.doesNotMatch(screens.at(-1), /SMS|WhatsApp/i);
  const loans = fake.all("loans");
  assert.equal(loans.length, 1);
  assert.equal(loans[0].status, "pending");
  assert.equal(loans[0].termMonths, 3);
  assert.equal(loans[0].memberId, "m1");
  assert.equal(loans[0].userId, "u1");
});

test("option 1 shows the loan once the SACCO approves it", async () => {
  await setPin();
  await dial(["3", "200000", "2", "1234"]);
  const [loan] = fake.all("loans");
  // What the web admin writes when it approves a loan.
  fake.seed("loans", loan.id, {...loan, status: "active",
    outstandingBalance: 212000, schedule: []});
  assert.match((await dial(["1", "1234"])).at(-1),
      /Active Loan: UGX 212000\./);
});

test("allows only one loan request awaiting approval", async () => {
  await setPin();
  await dial(["3", "200000", "2", "1234"]);
  assert.match((await dial(["3"])).at(-1), /awaiting approval/);
  assert.match(await send("3*100000*1*1234"), /awaiting approval/);
  assert.equal(fake.all("loans").length, 1);
});

test("two sessions at the same moment create only one loan", async () => {
  await setPin();
  const results = await Promise.all([
    send("3*300000*1*1234"),
    send("3*300000*1*1234"),
    send("3*300000*1*1234"),
  ]);
  assert.equal(fake.all("loans").length, 1);
  assert.equal(results.filter((r) => /has been received/.test(r)).length, 1);
  assert.equal(results.filter((r) => /awaiting approval/.test(r)).length, 2);
});

test("outstanding loans reduce the amount a member can request", async () => {
  await setPin();
  fake.seed("loans", "active1", {memberId: "m1", userId: "u1",
    status: "active", amount: 400000, outstandingBalance: 350000,
    schedule: []});
  assert.match((await dial(["3"])).at(1), /limit: UGX 150000/);
  assert.match((await dial(["3", "200000"])).at(-1), /exceeds/);
  assert.match(await send("3*200000*1*1234"), /exceeds/);
  assert.match((await dial(["3", "150000", "1", "1234"])).at(-1),
      /has been received/);
});

test("overdue loans block new requests", async () => {
  await setPin();
  fake.seed("loans", "late", {memberId: "m1", status: "active",
    amount: 100000, outstandingBalance: 50000,
    schedule: [{dueDate: "2020-01-01", payment: 50000, paid: 0}]});
  assert.match((await dial(["3"])).at(-1), /overdue/);
  assert.match(await send("3*10000*1*1234"), /overdue/);
});

test("retrying the same session does not duplicate a loan", async () => {
  await setPin();
  const sessionId = newSession();
  await send("3*100000*1*1234", {sessionId});
  assert.match(await send("3*100000*1*1234", {sessionId}),
      /already received/);
  assert.equal(fake.all("loans").length, 1);
});

// ---------- Deposits, balances and statements ----------

test("without a gateway, members report a deposit for the SACCO", async () => {
  await setPin();
  assert.match((await dial([])).at(0), /2\. Report a Deposit/);
  const screens = await dial(["2", "50000", "mp12345678", "1", "1234"]);
  assert.match(screens.at(1), /amount you paid/);
  assert.match(screens.at(2), /transaction ID/);
  assert.match(screens.at(3),
      /UGX 50000\nTransaction ID: MP12345678\n1\. Confirm/);
  assert.match(screens.at(4), /PIN/);
  assert.match(screens.at(5),
      /^END .*UGX 50000 \(ID MP12345678\) was sent to the SACCO/s);
  const [deposit] = fake.all("deposits");
  assert.equal(deposit.status, "pending");
  assert.equal(deposit.paymentStatus, "reported");
  assert.equal(deposit.reference, "MP12345678");
  assert.equal(deposit.amount, 50000);
  assert.equal(deposit.memberId, "m1");
  assert.equal(deposit.source, "USSD");
  // Not savings until an admin confirms it.
  assert.match((await dial(["1", "1234"])).at(-1), /Savings: UGX 0\./);
});

test("a transaction ID can be reported only once", async () => {
  await setPin();
  await dial(["2", "50000", "MP12345678", "1", "1234"]);
  assert.match((await dial(["2", "70000", "mp12345678", "1", "1234"])).at(-1),
      /already reported/);
  assert.equal(fake.all("deposits").length, 1);
});

test("deposit report: retry, cancel, bad ID and wrong PIN", async () => {
  await setPin();
  const sessionId = newSession();
  await send("2*50000*TX9999*1*1234", {sessionId});
  assert.match(await send("2*50000*TX9999*1*1234", {sessionId}),
      /already received/);
  assert.match((await dial(["2", "50000", "TX0001", "2"])).at(-1),
      /cancelled/);
  assert.match((await dial(["2", "50000", "ab"])).at(-1),
      /Invalid transaction ID/);
  assert.match((await dial(["2", "50000", "TX0002", "1", "9999"])).at(-1),
      /Incorrect PIN/);
  assert.equal(fake.all("deposits").length, 1);
});

test("a failing gateway marks the deposit failed", async () => {
  await setPin();
  process.env.FUNCTIONS_EMULATOR = "true";
  process.env.USSD_MOMO_API_URL = "http://127.0.0.1:1/collect";
  process.env.USSD_MOMO_API_TOKEN = "momo-token";
  assert.match((await dial([])).at(0), /2\. Deposit \(Mobile Money\)/);
  const screens = await dial(["2", "50000", "1", "1234"]);
  assert.match(screens.at(-1), /could not send a Mobile Money prompt/);
  const [deposit] = fake.all("deposits");
  assert.equal(deposit.status, "pending");
  assert.equal(deposit.paymentStatus, "failed");
});

test("deposit request reaches the Mobile Money gateway", async () => {
  await setPin();
  let received;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      received = {auth: req.headers.authorization, body: JSON.parse(body)};
      res.setHeader("x-request-id", "gw-1");
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    process.env.FUNCTIONS_EMULATOR = "true";
    process.env.USSD_MOMO_API_URL =
      `http://127.0.0.1:${server.address().port}/collect`;
    process.env.USSD_MOMO_API_TOKEN = "momo-token";
    const screens = await dial(["2", "50000", "1", "1234"],
        {phone: "0712345678"});
    assert.match(screens.at(-1), /enter your Mobile Money PIN/);
  } finally {
    server.close();
  }
  assert.equal(received.auth, "Bearer momo-token");
  assert.equal(received.body.phoneNumber, PHONE);
  assert.equal(received.body.amount, 50000);
  const [deposit] = fake.all("deposits");
  assert.equal(deposit.paymentStatus, "prompt_sent");
  assert.equal(deposit.paymentRequestId, "gw-1");
  assert.equal(deposit.reference, received.body.reference);
});

test("deposit can be cancelled", async () => {
  await setPin();
  process.env.USSD_MOMO_API_URL = "https://gateway.example/collect";
  assert.match((await dial(["2", "50000", "2"])).at(-1), /cancelled/);
  assert.equal(fake.all("deposits").length, 0);
});

test("balance counts every confirmed deposit for the member", async () => {
  await setPin();
  fake.seed("deposits", "a", {memberId: "m1", userId: null,
    amount: 100000, status: "confirmed"});
  fake.seed("deposits", "b", {memberId: "m1", userId: "u1",
    amount: 50000, status: "confirmed"});
  fake.seed("deposits", "c", {memberId: "m1", amount: 70000,
    status: "pending"});
  fake.seed("deposits", "d", {memberId: "other", amount: 999,
    status: "confirmed"});
  assert.match((await dial(["1", "1234"])).at(-1),
      /Savings: UGX 150000\. Active Loan: UGX 0\. Loan Limit: UGX 500000\./);
});

test("mini statement shows the three latest transactions", async () => {
  await setPin();
  const day = 86400000;
  for (const [id, daysAgo, amount] of [["a", 9, 1000], ["b", 3, 2000],
    ["c", 2, 3000], ["d", 1, 4000]]) {
    fake.seed("deposits", id, {memberId: "m1", amount, status: "confirmed",
      receivedAt: fake.timestamp(Date.now() - daysAgo * day)});
  }
  const statement = (await dial(["4", "1234"])).at(-1);
  assert.match(statement, /4000[\s\S]*3000[\s\S]*2000/);
  assert.doesNotMatch(statement, /1000\b/);
});

test("menu fits on one USSD screen even with a long name", async () => {
  fake.seed("members", "m1", {name: "Christopherson-Mugisha Wamala",
    memberNo: "IM-001", phone: PHONE, loanLimit: 0});
  await setPin();
  const menu = (await dial([])).at(-1);
  assert.ok(menu.length - 4 <= 160, `${menu.length - 4} characters`);
});

// ---------- Loan repayment reports (option 6) ----------

function seedActiveLoan(id = "l1", extra = {}) {
  fake.seed("loans", id, {memberId: "m1", userId: "u1", status: "active",
    amount: 300000, totalPayable: 330000, outstandingBalance: 330000,
    approvedAt: fake.timestamp(Date.parse("2026-10-01")),
    schedule: [], ...extra});
}

test("members report a loan repayment for the SACCO to confirm", async () => {
  await setPin();
  seedActiveLoan();
  assert.match((await dial([])).at(0), /6\. Repay a Loan/);
  const screens = await dial(["6", "100000", "mp777001", "1", "1234"]);
  assert.match(screens.at(1), /amount you paid/);
  assert.match(screens.at(2), /transaction ID/);
  assert.match(screens.at(3),
      /loan repayment of UGX 100000\nTransaction ID: MP777001\n1\. Confirm/);
  assert.match(screens.at(5),
      /^END .*UGX 100000 \(ID MP777001\) was sent to the SACCO/s);
  const [report] = fake.all("repaymentReports");
  assert.equal(report.status, "pending");
  assert.equal(report.loanId, "l1");
  assert.equal(report.amount, 100000);
  assert.equal(report.reference, "MP777001");
  assert.equal(report.userId, "u1");
  // The loan is untouched until an admin confirms the report.
  assert.equal(fake.get("loans", "l1").outstandingBalance, 330000);
  assert.equal(fake.all("repayments").length, 0);
});

test("a repayment goes to the oldest active loan", async () => {
  await setPin();
  const at = (iso) => fake.timestamp(Date.parse(iso));
  seedActiveLoan("newer", {approvedAt: at("2026-11-01")});
  seedActiveLoan("older", {approvedAt: at("2026-09-01")});
  seedActiveLoan("done", {status: "repaid",
    approvedAt: fake.timestamp(Date.parse("2026-01-01"))});
  await dial(["6", "5000", "TX5000", "1", "1234"]);
  assert.equal(fake.all("repaymentReports")[0].loanId, "older");
});

test("repayment report refuses no loan, too much and reused IDs",
    async () => {
      await setPin();
      assert.match((await dial(["6", "1000", "TX1000", "1", "1234"])).at(-1),
          /no active loan/);
      seedActiveLoan();
      assert.match((await dial(["6", "400000", "TX1001", "1", "1234"])).at(-1),
          /more than your loan balance of UGX 330000/);
      // An ID already used for a deposit cannot back a repayment, and back.
      await dial(["2", "20000", "SHARED01", "1", "1234"]);
      assert.match((await dial(["6", "20000", "shared01", "1", "1234"])).at(-1),
          /already reported/);
      await dial(["6", "20000", "TX2002", "1", "1234"]);
      assert.match((await dial(["2", "20000", "TX2002", "1", "1234"])).at(-1),
          /already reported/);
      assert.match((await dial(["6", "1000", "TX3003", "2"])).at(-1),
          /Repayment report cancelled/);
      assert.match((await dial(["6", "1000", "TX3003", "1", "9999"])).at(-1),
          /Incorrect PIN/);
      assert.equal(fake.all("repaymentReports").length, 1);
      assert.equal(fake.all("deposits").length, 1);
    });

test("an ID from a rejected report can be reported again", async () => {
  await setPin();
  fake.seed("deposits", "old", {memberId: "m1", reference: "MP900900",
    amount: 5000, status: "rejected"});
  assert.match((await dial(["2", "5000", "MP900900", "1", "1234"])).at(-1),
      /sent to the SACCO/);
});

test("an ID an admin already recorded as a repayment is refused", async () => {
  await setPin();
  seedActiveLoan();
  fake.seed("repayments", "r1", {memberId: "m1", loanId: "l1",
    reference: "RC123456", amount: 1000});
  assert.match((await dial(["6", "1000", "rc123456", "1", "1234"])).at(-1),
      /already reported/);
});

test("retrying a repayment session does not duplicate it", async () => {
  await setPin();
  seedActiveLoan();
  const sessionId = newSession();
  await send("6*1000*TX7777*1*1234", {sessionId});
  assert.match(await send("6*1000*TX7777*1*1234", {sessionId}),
      /already received/);
  assert.equal(fake.all("repaymentReports").length, 1);
});

// ---------- Admin PIN reset ----------

test("after an admin reset the member sets a new PIN", async () => {
  await setPin("1234");
  // What the admin portal writes: the whole document, without the hash.
  fake.seed("ussdPins", "m1", {resetAt: fake.timestamp(Date.now()),
    resetBy: "admin1"});
  const screens = await dial(["4321", "4321"]);
  assert.match(screens.at(0), /Your PIN was reset by the SACCO/);
  assert.match(screens.at(-1), /Your USSD PIN is set/);
  assert.match((await dial(["1", "4321"])).at(-1), /Savings/);
  assert.match((await dial(["1", "1234"])).at(-1), /Incorrect PIN/);
});

test("an admin reset also lifts a PIN lock", async () => {
  await setPin("1234");
  for (let i = 0; i < 5; i++) await dial(["1", "0000"]);
  assert.match((await dial(["1", "1234"])).at(-1), /locked/);
  fake.seed("ussdPins", "m1", {resetAt: fake.timestamp(Date.now()),
    resetBy: "admin1"});
  await setPin("2468");
  assert.match((await dial(["1", "2468"])).at(-1), /Savings/);
});
