/* eslint-disable require-jsdoc */
// Runs the USSD service on this computer so you can try it from a phone,
// for example with the "Test USSD" screen of the Expo app in Expo Go:
//
//   npm --prefix functions run demo
//
// It starts the Functions and Firestore emulators with demo members, a fake
// Mobile Money gateway (every prompt "succeeds") and a relay on port 5055
// that phones on the same Wi-Fi can reach. Nothing here touches the real
// Firebase project. Stop it with Ctrl+C.
const http = require("node:http");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const {spawnSync} = require("node:child_process");

const PROJECT = "demo-imara";
const RELAY_PORT = 5055;
const GATEWAY_PORT = 5056;
const FN = `http://127.0.0.1:5001/${PROJECT}/us-central1/ussdWebhook`;

const MEMBERS = [
  {id: "m1", name: "Grace Nakato", memberNo: "IM-001",
    phone: "+256712345678", email: "grace@example.com", loanLimit: 500000,
    savings: 150000},
  {id: "m2", name: "John Okello", memberNo: "IM-002",
    phone: "+256772000111", email: "john@example.com", loanLimit: 300000,
    savings: 0},
];

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  // Not inside the emulators yet: start them, running this file inside.
  const env = {
    ...process.env,
    USSD_MOMO_API_URL: `http://127.0.0.1:${GATEWAY_PORT}/collect`,
    // Seconds the emulator waits for the function code to load (default
    // 10); a busy laptop can need longer.
    FUNCTIONS_DISCOVERY_TIMEOUT:
      process.env.FUNCTIONS_DISCOVERY_TIMEOUT || "60",
  };
  delete env.npm_config_prefix;
  const windows = process.platform === "win32";
  const script = "node functions/test/ussd-demo.js";
  const result = spawnSync(windows ? "npx.cmd" : "npx", [
    "--yes", "firebase-tools", "emulators:exec",
    "--only", "functions,firestore",
    "--project", PROJECT,
    windows ? `"${script}"` : script,
  ], {
    cwd: path.join(__dirname, "../.."),
    env,
    stdio: "inherit",
    shell: windows,
  });
  process.exit(result.status === null ? 1 : result.status);
}

const {initializeApp} = require("firebase-admin/app");
const {getFirestore, FieldValue} = require("firebase-admin/firestore");

initializeApp({projectId: PROJECT});
const db = getFirestore();

const secretFile = path.join(__dirname, "../.secret.local");
const keyLine = fs.existsSync(secretFile) && fs.readFileSync(secretFile, "utf8")
    .split(/\r?\n/).find((line) => line.startsWith("USSD_WEBHOOK_SECRET="));
if (!keyLine) {
  console.error("Add USSD_WEBHOOK_SECRET=... to functions/.secret.local");
  process.exit(1);
}
const KEY = keyLine.split("=").slice(1).join("=").trim();

async function seed() {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  await fetch(`http://${host}/emulator/v1/projects/${PROJECT}` +
    "/databases/(default)/documents", {method: "DELETE"});
  await db.doc("admins/demo-admin").set({});
  for (const m of MEMBERS) {
    await db.doc(`members/${m.id}`).set({name: m.name, memberNo: m.memberNo,
      phone: m.phone, email: m.email, loanLimit: m.loanLimit});
    if (m.savings > 0) {
      await db.doc(`deposits/seed-${m.id}`).set({memberId: m.id,
        memberName: m.name, memberNo: m.memberNo, amount: m.savings,
        method: "Mobile Money", status: "confirmed", createdBy: "seed",
        createdAt: FieldValue.serverTimestamp()});
    }
  }
}

// Same repayment schedule the web admin creates when it approves a loan.
function approvedLoanFields(data) {
  const principal = Number(data.amount);
  const count = Number(data.termMonths);
  const monthlyRate = Number(data.annualRate) / 1200;
  const regularPayment = monthlyRate === 0 ?
    principal / count :
    principal * monthlyRate / (1 - (1 + monthlyRate) ** -count);
  let balance = principal;
  const schedule = Array.from({length: count}, (_, index) => {
    const dueDate = new Date();
    dueDate.setDate(1);
    dueDate.setMonth(dueDate.getMonth() + index + 1);
    const interest = Math.round(balance * monthlyRate);
    const principalDue = index === count - 1 ?
      balance :
      Math.min(balance, Math.max(0, Math.round(regularPayment) - interest));
    balance = Math.max(0, balance - principalDue);
    return {number: index + 1, dueDate: dueDate.toISOString().slice(0, 10),
      principal: principalDue, interest, payment: principalDue + interest,
      balance, paid: 0};
  });
  const totalPayable = schedule.reduce((sum, item) => sum + item.payment, 0);
  return {status: "active", schedule, totalPayable,
    outstandingBalance: totalPayable, reviewedBy: "demo-admin",
    approvedAt: FieldValue.serverTimestamp()};
}

// What a SACCO admin would do in the web admin: approve every pending loan
// and confirm every deposit whose Mobile Money prompt went out.
async function approveAll() {
  let loans = 0;
  let deposits = 0;
  for (const doc of (await db.collection("loans")
      .where("status", "==", "pending").get()).docs) {
    await doc.ref.update(approvedLoanFields(doc.data()));
    loans += 1;
  }
  for (const doc of (await db.collection("deposits")
      .where("status", "==", "pending").get()).docs) {
    if (doc.data().paymentStatus !== "prompt_sent") continue;
    await doc.ref.update({status: "confirmed",
      verifiedAt: FieldValue.serverTimestamp(), verifiedBy: "demo-admin"});
    deposits += 1;
  }
  return {loans, deposits};
}

async function records() {
  const names = Object.fromEntries(MEMBERS.map((m) => [m.id, m.name]));
  const pick = (snap, kind) => snap.docs
      .map((doc) => ({doc, data: doc.data()}))
      .filter(({data}) => data.createdBy !== "seed")
      .map(({doc, data}) => ({
        id: doc.id,
        kind,
        member: names[data.memberId] || data.memberId,
        amount: data.amount,
        status: data.status,
        detail: kind === "loan" ?
          `${data.termMonths} month(s)` +
            (data.outstandingBalance ?
              `, balance UGX ${data.outstandingBalance}` : "") :
          `payment ${data.paymentStatus || "-"}`,
        createdAt: data.createdAt ? data.createdAt.toMillis() : 0,
      }));
  const [loans, deposits, pins] = await Promise.all([
    db.collection("loans").get(),
    db.collection("deposits").get(),
    db.collection("ussdPins").get(),
  ]);
  return {
    members: MEMBERS.map((m) => ({name: m.name, phone: m.phone,
      loanLimit: m.loanLimit,
      pinSet: pins.docs.some((d) => d.id === m.id && d.data().pinHash)})),
    records: [...pick(loans, "loan"), ...pick(deposits, "deposit")]
        .sort((a, b) => b.createdAt - a.createdAt),
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 10000) req.destroy();
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function send(res, status, body, type = "application/json") {
  res.writeHead(status, {"content-type": type});
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

// Relay for phones on the Wi-Fi: forwards USSD requests to the function the
// way Africa's Talking would (form post with the webhook key).
const relay = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://relay");
    console.log(`[relay] ${req.method} ${url.pathname}`);
    if (req.method === "GET" && url.pathname === "/health") {
      return send(res, 200, {ok: true, members: MEMBERS.map((m) => m.phone)});
    }
    if (req.method === "POST" && url.pathname === "/ussd") {
      const {sessionId, serviceCode, phoneNumber, text} =
        JSON.parse(await readBody(req) || "{}");
      const target = new URL(FN);
      target.searchParams.set("key", KEY);
      const reply = await fetch(target, {
        method: "POST",
        headers: {"content-type": "application/x-www-form-urlencoded"},
        body: new URLSearchParams({sessionId: String(sessionId || ""),
          serviceCode: String(serviceCode || "*123#"),
          phoneNumber: String(phoneNumber || ""),
          text: String(text || "")}).toString(),
      });
      const replyText = await reply.text();
      console.log(`[ussd] ${phoneNumber} "${text}" -> ` +
        replyText.replace(/\n/g, " | "));
      return send(res, reply.status, replyText, "text/plain");
    }
    if (req.method === "GET" && url.pathname === "/records") {
      return send(res, 200, await records());
    }
    if (req.method === "POST" && url.pathname === "/approve") {
      const done = await approveAll();
      console.log(`[sacco] approved ${done.loans} loan(s), ` +
        `confirmed ${done.deposits} deposit(s)`);
      return send(res, 200, done);
    }
    if (req.method === "POST" && url.pathname === "/reset") {
      await seed();
      console.log("[sacco] demo data reset");
      return send(res, 200, {ok: true});
    }
    return send(res, 404, {error: "not found"});
  } catch (error) {
    console.error("[relay] error", error);
    return send(res, 500, {error: error.message});
  }
});

// Stands in for the Mobile Money provider: accepts every collection request.
const gateway = http.createServer(async (req, res) => {
  const body = JSON.parse(await readBody(req) || "{}");
  console.log(`[momo] prompt sent to ${body.phoneNumber} ` +
    `for UGX ${body.amount} (${body.reference})`);
  res.writeHead(200, {"content-type": "application/json",
    "x-request-id": `demo-${Date.now()}`});
  res.end(JSON.stringify({status: "pending"}));
});

function lanAddresses() {
  return Object.entries(os.networkInterfaces())
      .filter(([name]) => !/^(docker|br-|veth|lo)/.test(name))
      .flatMap(([, list]) => list || [])
      .filter((a) => a.family === "IPv4" && !a.internal)
      .map((a) => a.address);
}

(async () => {
  await seed();
  await new Promise((resolve) => gateway.listen(GATEWAY_PORT, "127.0.0.1",
      resolve));
  await new Promise((resolve) => relay.listen(RELAY_PORT, "0.0.0.0",
      resolve));
  console.log("\nUSSD demo is running.");
  for (const ip of lanAddresses()) {
    console.log(`  Phones on this Wi-Fi: http://${ip}:${RELAY_PORT}`);
  }
  console.log("  Demo members:");
  for (const m of MEMBERS) {
    console.log(`    ${m.name}  ${m.phone}  limit UGX ${m.loanLimit}`);
  }
  console.log("Press Ctrl+C to stop.\n");
  // Keep running until Ctrl+C; emulators:exec then stops the emulators.
  await new Promise(() => {});
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
