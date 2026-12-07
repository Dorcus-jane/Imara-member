/* eslint-disable require-jsdoc */
const crypto = require("crypto");
const {promisify} = require("util");
const {initializeApp, getApps} = require("firebase-admin/app");
const {
  getFirestore,
  FieldValue,
  Timestamp,
} = require("firebase-admin/firestore");
// The logger alone: the whole package adds seconds to every cold start.
const logger = require("firebase-functions/logger");
const {defineSecret} = require("firebase-functions/params");
const {normalizePhone} = require("./phone");

if (getApps().length === 0) {
  initializeApp();
}

const db = getFirestore();
const scrypt = promisify(crypto.scrypt);
const PIN_LENGTH = 4;
const PIN_ATTEMPT_LIMIT = 5;
const PIN_LOCK_MS = 15 * 60 * 1000;
const SACCO_NAME = process.env.SACCO_NAME || "Imara SACCO";
const mobileMoneyToken = defineSecret("USSD_MOMO_API_TOKEN");
const webhookSecret = defineSecret("USSD_WEBHOOK_SECRET");
// Browsers may only call the webhook from a local dev server (the USSD
// simulator). The USSD gateway itself is a server and is not affected by CORS.
const LOCAL_ORIGINS = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const LOCKED_MESSAGE =
  "USSD PIN locked for 15 minutes. Please try again later.";
const NOT_REGISTERED_MESSAGE =
  "Your phone number is not registered. Please visit your SACCO.";
const PENDING_LOAN_MESSAGE =
  "You already have a loan request awaiting approval.";
const OVERDUE_MESSAGE =
  "You have an overdue loan. Please clear it before applying.";

function responseText(res, message, status = 200) {
  res.status(status).type("text/plain").send(message);
}

function end(message) {
  return `END ${message}`;
}

function continueSession(message) {
  return `CON ${message}`;
}

function parseBody(req) {
  if (req.body && typeof req.body === "object" &&
      !Buffer.isBuffer(req.body)) {
    return req.body;
  }

  const rawBody = req.rawBody ? req.rawBody.toString("utf8") : req.body;
  if (typeof rawBody !== "string" || rawBody.length > 4096) {
    return {};
  }

  const contentType = String(req.get("content-type") || "").toLowerCase();
  if (contentType.includes("application/json")) {
    try {
      return JSON.parse(rawBody);
    } catch (error) {
      return {};
    }
  }

  return Object.fromEntries(new URLSearchParams(rawBody));
}

// The USSD gateway (e.g. Africa's Talking) cannot sign its callbacks, so the
// callback URL registered with it carries a secret: .../ussdWebhook?key=SECRET
function hasValidKey(req, secret) {
  const provided = String((req.query && req.query.key) || "");
  if (!secret || !provided) {
    return false;
  }
  const digest = (value) => crypto.createHash("sha256").update(value).digest();
  return crypto.timingSafeEqual(digest(provided), digest(secret));
}

function phoneCandidates(phoneNumber) {
  const normalized = normalizePhone(phoneNumber);
  if (!normalized) {
    return [];
  }
  const subscriber = normalized.slice(4);
  // Older records may have been saved without the +256 form.
  return [normalized, `256${subscriber}`, `0${subscriber}`, subscriber];
}

// The member record (kept by the SACCO admin) is the source of truth for the
// phone number. A mobile-app account is optional for USSD banking.
async function findAccount(phoneNumber) {
  const candidates = phoneCandidates(phoneNumber);
  if (!candidates.length) {
    return {error: "invalid"};
  }

  const members = await db.collection("members")
      .where("phone", "in", candidates)
      .limit(2)
      .get();
  if (members.size > 1) {
    return {error: "ambiguous"};
  }
  if (members.empty) {
    return {error: "not_found"};
  }

  const memberId = members.docs[0].id;
  const users = await db.collection("users")
      .where("memberId", "==", memberId)
      .limit(2)
      .get();
  return {
    memberId,
    member: members.docs[0].data(),
    userId: users.size === 1 ? users.docs[0].id : null,
    phone: normalizePhone(phoneNumber),
  };
}

function pinRef(memberId) {
  // Server-only collection: firestore.rules denies all client access.
  return db.collection("ussdPins").doc(memberId);
}

function asNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function isOverdue(loans) {
  const today = new Date().toISOString().slice(0, 10);
  return loans.some((loan) => loan.status === "active" &&
    (loan.schedule || []).some((payment) =>
      String(payment.dueDate || "") < today &&
      asNumber(payment.paid) < asNumber(payment.payment)));
}

// One place decides loan eligibility, for the menu and for the final request.
function summarizeLoans(loanRows, loanLimitValue) {
  const loanBalance = loanRows
      .filter((item) => item.status === "active")
      .reduce((sum, item) => sum + asNumber(
        item.outstandingBalance !== undefined &&
        item.outstandingBalance !== null ?
          item.outstandingBalance : item.amount), 0);
  const loanLimit = asNumber(loanLimitValue);
  return {
    loanBalance,
    loanLimit,
    availableLoanLimit: Math.max(0, loanLimit - loanBalance),
    hasPendingLoan: loanRows.some((item) => item.status === "pending"),
    overdue: isOverdue(loanRows),
  };
}

async function getMemberContext(account) {
  const [deposits, loans, repayments, transactions] = await Promise.all(
      ["deposits", "loans", "repayments", "transactions"].map((name) =>
        db.collection(name).where("memberId", "==", account.memberId).get()));
  const depositRows = deposits.docs.map((item) => item.data());
  const loanRows = loans.docs.map((item) => item.data());
  const savings = depositRows
      .filter((item) => item.status !== "pending" && item.status !== "rejected")
      .reduce((sum, item) => sum + asNumber(item.amount), 0);

  return {
    deposits: depositRows,
    loans: loanRows,
    repayments: repayments.docs.map((item) => item.data()),
    transactions: transactions.docs.map((item) => item.data()),
    savings,
    ...summarizeLoans(loanRows, account.member.loanLimit),
  };
}

function pinIsValid(pin) {
  return new RegExp(`^\\d{${PIN_LENGTH}}$`).test(String(pin || ""));
}

async function createPinHash(pin) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = await scrypt(pin, salt, 64);
  return `scrypt$${salt}$${hash.toString("hex")}`;
}

async function matchesPin(pin, pinHash) {
  if (!pinIsValid(pin) || typeof pinHash !== "string") {
    return false;
  }
  const [algorithm, salt, expectedHex] = pinHash.split("$");
  if (algorithm !== "scrypt" || !salt ||
      !/^[a-f0-9]{128}$/i.test(expectedHex || "")) {
    return false;
  }

  const expected = Buffer.from(expectedHex, "hex");
  const actual = await scrypt(pin, salt, expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

function timestampMillis(value) {
  if (!value) {
    return 0;
  }
  if (typeof value.toMillis === "function") {
    return value.toMillis();
  }
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

// Checks the PIN and, only when it matches, writes fieldsOnSuccess in the
// same transaction (used to change the PIN atomically).
async function verifyPin(memberId, pin, fieldsOnSuccess = {}) {
  const ref = pinRef(memberId);
  let result = "incorrect";
  await db.runTransaction(async (transaction) => {
    result = "incorrect";
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) {
      return;
    }

    const current = snapshot.data();
    if (timestampMillis(current.lockedUntil) > Date.now()) {
      result = "locked";
      return;
    }

    if (await matchesPin(pin, current.pinHash)) {
      transaction.set(ref, {
        failedAttempts: 0,
        lockedUntil: FieldValue.delete(),
        ...fieldsOnSuccess,
      }, {merge: true});
      result = "valid";
      return;
    }

    const attempts = asNumber(current.failedAttempts) + 1;
    const update = {failedAttempts: attempts};
    if (attempts >= PIN_ATTEMPT_LIMIT) {
      update.lockedUntil = Timestamp.fromMillis(
          Date.now() + PIN_LOCK_MS);
      update.failedAttempts = 0;
      result = "locked";
    }
    transaction.set(ref, update, {merge: true});
  });
  return result;
}

function pinFailure(verified) {
  return end(verified === "locked" ?
    LOCKED_MESSAGE : "Incorrect PIN. Please dial again.");
}

function menu(name) {
  return continueSession(
      `Welcome to ${SACCO_NAME}, ${name}\n` +
      "1. Balances\n" +
      (mobileMoneyConfigured() ?
        "2. Deposit (Mobile Money)\n" : "2. Report a Deposit\n") +
      "3. Quick Loan\n" +
      "4. Mini Statement\n" +
      "5. Change PIN\n" +
      "6. Repay a Loan");
}

function firstName(member) {
  const name = String(member.name || "Member").trim().split(/\s+/)[0];
  return (name || "Member").slice(0, 15);
}

function dateLabel(value) {
  const milliseconds = timestampMillis(value);
  if (!milliseconds) {
    return "Recent";
  }
  return new Intl.DateTimeFormat("en-UG", {
    day: "numeric",
    month: "short",
  }).format(new Date(milliseconds));
}

function buildStatement(context) {
  if (context.transactions.length) {
    return context.transactions
        .map((item) => {
          const type = String(
              item.type || item.transactionType || "Transaction");
          const amount = asNumber(item.amount !== undefined ?
            item.amount : item.value);
          return {
            date: item.createdAt || item.date || item.timestamp,
            type,
            amount: /loan|disburs/i.test(type) ? -Math.abs(amount) : amount,
          };
        })
        .sort((a, b) =>
          timestampMillis(b.date) - timestampMillis(a.date)).slice(0, 3);
  }

  const rows = [
    ...context.deposits
        .filter((item) =>
          item.status !== "pending" && item.status !== "rejected")
        .map((item) => ({
          date: item.receivedAt || item.createdAt,
          type: "Deposit",
          amount: asNumber(item.amount),
        })),
    ...context.loans
        .filter((item) => item.status === "active" || item.status === "repaid")
        .map((item) => ({
          date: item.approvedAt || item.createdAt,
          type: "Loan",
          amount: -asNumber(item.amount),
        })),
    ...context.repayments.map((item) => ({
      date: item.createdAt,
      type: "Repayment",
      amount: asNumber(item.amount),
    })),
  ];
  return rows.sort((a, b) =>
    timestampMillis(b.date) - timestampMillis(a.date)).slice(0, 3);
}

function formatStatement(rows) {
  if (!rows.length) {
    return "No recent transactions.";
  }
  return rows.map((item) =>
    `${dateLabel(item.date)} ${item.type} UGX ${Math.round(item.amount)}`)
      .join("\n");
}

function sessionDocumentId(sessionId, phoneNumber) {
  const key = `${phoneNumber}:${sessionId}`;
  return `ussd_${crypto.createHash("sha256").update(key).digest("hex")}`;
}

async function initiateMobileMoneyCollection({
  phoneNumber,
  amount,
  reference,
  account,
}) {
  const apiUrl = process.env.USSD_MOMO_API_URL;
  const apiToken = mobileMoneyToken.value();
  if (!apiUrl || !apiToken) {
    throw new Error("Mobile Money collection gateway is not configured");
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(apiUrl);
  } catch (error) {
    throw new Error("Mobile Money collection gateway URL is invalid");
  }
  if (parsedUrl.protocol !== "https:" &&
      process.env.FUNCTIONS_EMULATOR !== "true") {
    throw new Error("Mobile Money collection gateway must use HTTPS");
  }

  const gatewayResponse = await fetch(parsedUrl, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      phoneNumber,
      amount,
      currency: "UGX",
      reference,
      metadata: {
        memberId: account.memberId,
        memberNo: account.member.memberNo || "",
        source: "USSD",
      },
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!gatewayResponse.ok) {
    throw new Error(`Mobile Money gateway returned ${gatewayResponse.status}`);
  }
  return {
    requestId: gatewayResponse.headers.get("x-request-id") || "",
  };
}

async function createDeposit({sessionId, account, amount}) {
  const depositId = sessionDocumentId(sessionId, account.phone);
  const depositRef = db.collection("deposits").doc(depositId);
  const reference = `USSD-${depositId.slice(5, 17).toUpperCase()}`;
  let created = false;

  await db.runTransaction(async (transaction) => {
    created = false;
    const snapshot = await transaction.get(depositRef);
    if (snapshot.exists) {
      return;
    }
    transaction.create(depositRef, {
      userId: account.userId,
      memberId: account.memberId,
      memberName: account.member.name || "",
      memberNo: account.member.memberNo || "",
      amount,
      method: "Mobile Money",
      reference,
      phone: account.phone,
      receivedAt: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp(),
      createdBy: "USSD",
      status: "pending",
      source: "USSD",
      paymentStatus: "initiating",
    });
    created = true;
  });

  if (!created) {
    const existing = (await depositRef.get()).data();
    return existing.paymentStatus === "prompt_sent" ?
      end(`A Mobile Money prompt was already sent for UGX ${amount}.`) :
      end(
          "This deposit request was already received. " +
          "Contact your SACCO before retrying.");
  }

  try {
    const result = await initiateMobileMoneyCollection({
      phoneNumber: account.phone,
      amount,
      reference,
      account,
    });
    await depositRef.update({
      paymentStatus: "prompt_sent",
      paymentRequestId: String(result.requestId || ""),
      paymentPromptSentAt: FieldValue.serverTimestamp(),
    });
    return end(
        `Please enter your Mobile Money PIN on the prompt sent to your phone ` +
        `to complete your deposit of UGX ${amount}.`);
  } catch (error) {
    await depositRef.update({
      paymentStatus: "failed",
      paymentError: "collection_request_failed",
    });
    logger.error("USSD Mobile Money collection request failed", {
      depositId,
      error: error.message,
    });
    return end(
        "We could not send a Mobile Money prompt. " +
        "Contact your SACCO before retrying.");
  }
}

// Without a Mobile Money gateway, members pay the SACCO the usual way (agent,
// the SACCO's Mobile Money number, bank) and report the payment here. It is
// saved as a pending deposit that an admin confirms in the web admin.
const TRANSACTION_ID_PATTERN = /^[A-Z0-9.-]{4,30}$/;

function mobileMoneyConfigured() {
  return Boolean(process.env.USSD_MOMO_API_URL);
}

// A transaction ID may back only one deposit or repayment, whichever way it
// was recorded. Reports an admin rejected do not count, so a member can
// report the same payment again once it has arrived.
async function transactionIdUsed(transaction, transactionId) {
  const snapshots = await Promise.all(
      ["deposits", "repaymentReports", "repayments"].map((name) =>
        transaction.get(db.collection(name)
            .where("reference", "==", transactionId).limit(5))));
  return snapshots.some((snapshot) =>
    snapshot.docs.some((item) => item.data().status !== "rejected"));
}

async function reportDeposit({sessionId, account, amount, transactionId}) {
  const depositRef = db.collection("deposits")
      .doc(sessionDocumentId(sessionId, account.phone));
  let outcome = "";

  await db.runTransaction(async (transaction) => {
    outcome = "";
    if ((await transaction.get(depositRef)).exists) {
      outcome = "duplicate";
      return;
    }
    if (await transactionIdUsed(transaction, transactionId)) {
      outcome = "used";
      return;
    }
    transaction.create(depositRef, {
      userId: account.userId,
      memberId: account.memberId,
      memberName: account.member.name || "",
      memberNo: account.member.memberNo || "",
      amount,
      method: "Mobile Money",
      reference: transactionId,
      phone: account.phone,
      receivedAt: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp(),
      createdBy: "USSD",
      status: "pending",
      source: "USSD",
      paymentStatus: "reported",
    });
    outcome = "created";
  });

  if (outcome === "duplicate") {
    return end("This deposit report was already received.");
  }
  if (outcome === "used") {
    return end(
        "This transaction ID was already reported. " +
        "Contact your SACCO if this is a mistake.");
  }
  return end(
      `Thank you. Your deposit of UGX ${amount} (ID ${transactionId}) was ` +
      "sent to the SACCO. It shows in your balance once confirmed.");
}

function outstandingBalance(loan) {
  const value = [loan.outstandingBalance, loan.totalPayable, loan.amount]
      .find((item) => item !== undefined && item !== null);
  return asNumber(value);
}

// Repayments go to the member's oldest active loan; the admin sees which one
// when confirming.
function loanToRepay(loanDocs) {
  return loanDocs
      .filter((item) => item.data().status === "active")
      .sort((a, b) => timestampMillis(a.data().approvedAt) -
        timestampMillis(b.data().approvedAt))[0];
}

// Like a deposit report: the member has paid the SACCO the usual way, and an
// admin confirms the report before it reduces the loan balance.
async function reportRepayment({sessionId, account, amount, transactionId}) {
  const reportRef = db.collection("repaymentReports")
      .doc(sessionDocumentId(sessionId, account.phone));
  const loansQuery = db.collection("loans")
      .where("memberId", "==", account.memberId);
  let outcome = "";
  let balance = 0;

  await db.runTransaction(async (transaction) => {
    outcome = "";
    if ((await transaction.get(reportRef)).exists) {
      outcome = "duplicate";
      return;
    }
    if (await transactionIdUsed(transaction, transactionId)) {
      outcome = "used";
      return;
    }
    const loan = loanToRepay((await transaction.get(loansQuery)).docs);
    if (!loan) {
      outcome = "no_loan";
      return;
    }
    balance = outstandingBalance(loan.data());
    if (amount > balance) {
      outcome = "too_much";
      return;
    }
    transaction.create(reportRef, {
      userId: account.userId,
      memberId: account.memberId,
      memberName: account.member.name || "",
      memberNo: account.member.memberNo || "",
      loanId: loan.id,
      amount,
      reference: transactionId,
      phone: account.phone,
      status: "pending",
      source: "USSD",
      createdAt: FieldValue.serverTimestamp(),
      createdBy: "USSD",
    });
    outcome = "created";
  });

  return {
    created: end(
        `Thank you. Your loan repayment of UGX ${amount} ` +
        `(ID ${transactionId}) was sent to the SACCO. ` +
        "Your balance updates once confirmed."),
    duplicate: end("This repayment report was already received."),
    used: end(
        "This transaction ID was already reported. " +
        "Contact your SACCO if this is a mistake."),
    no_loan: end("You have no active loan to repay."),
    too_much: end(
        `Amount is more than your loan balance of UGX ${Math.round(balance)}.` +
        " Please dial again."),
  }[outcome];
}

const REPORTS = {
  deposit: {
    label: "deposit",
    cancelled: "Deposit report cancelled.",
    save: reportDeposit,
  },
  repayment: {
    label: "loan repayment",
    cancelled: "Repayment report cancelled.",
    save: reportRepayment,
  },
};

// Screens: amount, transaction ID, confirm, PIN. inputs[0] is the menu option.
async function handlePaymentReport({sessionId, account, inputs, kind}) {
  const report = REPORTS[kind];
  if (inputs.length === 1) {
    return continueSession("Enter the amount you paid in UGX:");
  }
  const amount = Number(inputs[1]);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return end("Enter a valid whole-number amount and dial again.");
  }
  if (inputs.length === 2) {
    return continueSession(
        "Enter the transaction ID from your payment message:");
  }
  const transactionId = inputs[2].trim().toUpperCase();
  if (!TRANSACTION_ID_PATTERN.test(transactionId)) {
    return end("Invalid transaction ID. Please dial again.");
  }
  if (inputs.length === 3) {
    return continueSession(
        `Report ${report.label} of UGX ${amount}\n` +
        `Transaction ID: ${transactionId}\n1. Confirm\n2. Cancel`);
  }
  if (inputs.length === 4 && /^[12]$/.test(inputs[3])) {
    return inputs[3] === "2" ?
      end(report.cancelled) :
      continueSession("Enter your 4-digit USSD PIN to confirm:");
  }
  if (inputs.length !== 5 || inputs[3] !== "1" || !pinIsValid(inputs[4])) {
    return end("Invalid selection. Please dial again.");
  }
  const verified = await verifyPin(account.memberId, inputs[4]);
  if (verified !== "valid") {
    return pinFailure(verified);
  }
  return report.save({sessionId, account, amount, transactionId});
}

// Eligibility is re-checked inside the transaction that creates the loan, and
// the member's PIN document is written as a lock, so two sessions at the same
// time cannot both get a request in.
async function createLoanRequest({sessionId, account, amount, termMonths}) {
  const loanRef = db.collection("loans")
      .doc(sessionDocumentId(sessionId, account.phone));
  const memberRef = db.collection("members").doc(account.memberId);
  const loansQuery = db.collection("loans")
      .where("memberId", "==", account.memberId);
  const lockRef = pinRef(account.memberId);
  let outcome = "";

  await db.runTransaction(async (transaction) => {
    const existing = await transaction.get(loanRef);
    if (existing.exists) {
      outcome = "duplicate";
      return;
    }
    await transaction.get(lockRef);
    const member = await transaction.get(memberRef);
    const loans = await transaction.get(loansQuery);
    const summary = summarizeLoans(
        loans.docs.map((item) => item.data()),
        member.exists ? member.data().loanLimit : 0);
    if (summary.hasPendingLoan) {
      outcome = "pending";
      return;
    }
    if (summary.overdue) {
      outcome = "overdue";
      return;
    }
    if (amount > summary.availableLoanLimit) {
      outcome = "limit";
      return;
    }

    transaction.create(loanRef, {
      userId: account.userId,
      memberId: account.memberId,
      memberName: account.member.name || "",
      memberNo: account.member.memberNo || "",
      amount,
      annualRate: Number(process.env.USSD_LOAN_ANNUAL_RATE || 12),
      termMonths,
      purpose: "Quick loan request via USSD",
      guarantorName: "",
      guarantorPhone: "",
      status: "pending",
      createdAt: FieldValue.serverTimestamp(),
      createdBy: "USSD",
      source: "USSD",
    });
    transaction.set(lockRef, {
      lastLoanRequestAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    outcome = "created";
  });

  return {
    created: end(
        `Your loan request of UGX ${amount} has been received ` +
        "for approval. Dial again and choose 1 to see it once approved."),
    duplicate: end("Your loan request was already received for approval."),
    pending: end(PENDING_LOAN_MESSAGE),
    overdue: end(OVERDUE_MESSAGE),
    limit: end("Amount exceeds your eligible limit. Please dial again."),
  }[outcome];
}

async function saveFirstPin(memberId, pin) {
  const ref = pinRef(memberId);
  const pinHash = await createPinHash(pin);
  let saved = false;
  await db.runTransaction(async (transaction) => {
    saved = false;
    const snapshot = await transaction.get(ref);
    if (snapshot.exists && snapshot.data().pinHash) {
      return;
    }
    transaction.set(ref, {
      pinHash,
      failedAttempts: 0,
      lockedUntil: FieldValue.delete(),
    }, {merge: true});
    saved = true;
  });
  return saved;
}

async function handleSession({sessionId, phoneNumber, text}) {
  if (!sessionId || !phoneNumber || typeof text !== "string") {
    return end("Invalid request. Please try again.");
  }

  const account = await findAccount(phoneNumber);
  if (account.error === "invalid") {
    return end("Invalid phone number. Please contact your SACCO.");
  }
  if (account.error === "ambiguous") {
    return end(
        "We could not identify your account. " +
        "Please contact your SACCO.");
  }
  if (account.error) {
    return end(NOT_REGISTERED_MESSAGE);
  }

  const {memberId} = account;
  const inputs = text ? text.split("*") : [];
  const pinSnapshot = await pinRef(memberId).get();
  if (!pinSnapshot.exists || !pinSnapshot.data().pinHash) {
    if (inputs.length === 0) {
      // An admin reset replaces the PIN document with only resetAt/resetBy.
      const heading = pinSnapshot.exists && pinSnapshot.data().resetAt ?
        "Your PIN was reset by the SACCO." : "First-Time PIN Setup";
      return continueSession(
          `${SACCO_NAME}: ${heading}\nEnter a new 4-digit USSD PIN:`);
    }
    if (inputs.length === 1 && pinIsValid(inputs[0])) {
      return continueSession("Confirm your new 4-digit USSD PIN:");
    }
    if (inputs.length === 2 && pinIsValid(inputs[0]) &&
        pinIsValid(inputs[1])) {
      if (inputs[0] !== inputs[1]) {
        return end("PINs did not match. Dial again to set up your USSD PIN.");
      }
      const saved = await saveFirstPin(memberId, inputs[0]);
      return saved ?
        end("Your USSD PIN is set. Dial again to use SACCO USSD banking.") :
        end("PIN setup could not be completed. Please dial again.");
    }
    return end("Invalid PIN. Dial again to set up a 4-digit USSD PIN.");
  }

  if (inputs.length === 0) {
    return menu(firstName(account.member));
  }

  const option = inputs[0];
  if (option === "1") {
    if (inputs.length === 1) {
      return continueSession("Enter your 4-digit USSD PIN:");
    }
    if (inputs.length !== 2 || !pinIsValid(inputs[1])) {
      return end("Invalid PIN. Please dial again.");
    }
    const verified = await verifyPin(memberId, inputs[1]);
    if (verified !== "valid") {
      return pinFailure(verified);
    }
    const context = await getMemberContext(account);
    return end(
        `Savings: UGX ${Math.round(context.savings)}. ` +
        `Active Loan: UGX ${Math.round(context.loanBalance)}. ` +
        `Loan Limit: UGX ${Math.round(context.loanLimit)}.`);
  }

  if (option === "2") {
    if (!mobileMoneyConfigured()) {
      return handlePaymentReport({sessionId, account, inputs, kind: "deposit"});
    }
    if (inputs.length === 1) {
      return continueSession("Enter deposit amount in UGX:");
    }
    const amount = Number(inputs[1]);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return end("Enter a valid whole-number amount and dial again.");
    }
    if (inputs.length === 2) {
      return continueSession(
          `Deposit UGX ${amount} via Mobile Money?\n1. Confirm\n2. Cancel`);
    }
    if (inputs.length === 3 && /^[12]$/.test(inputs[2])) {
      return inputs[2] === "2" ?
        end("Deposit cancelled.") :
        continueSession("Enter your 4-digit USSD PIN to confirm deposit:");
    }
    if (inputs.length !== 4 || inputs[2] !== "1" ||
        !pinIsValid(inputs[3])) {
      return end("Invalid selection. Please dial again.");
    }
    const verified = await verifyPin(memberId, inputs[3]);
    if (verified !== "valid") {
      return pinFailure(verified);
    }
    return createDeposit({sessionId, account, amount});
  }

  if (option === "3") {
    if (inputs.length <= 2) {
      const context = await getMemberContext(account);
      if (context.hasPendingLoan) {
        return end(PENDING_LOAN_MESSAGE);
      }
      if (context.overdue) {
        return end(OVERDUE_MESSAGE);
      }
      if (context.availableLoanLimit <= 0) {
        return end("You are not currently eligible for a quick loan.");
      }
      if (inputs.length === 1) {
        return continueSession(
            `Available loan limit: UGX ` +
            `${Math.floor(context.availableLoanLimit)}.\n` +
            "Enter requested loan amount in UGX:");
      }
      const amount = Number(inputs[1]);
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        return end("Enter a valid whole-number amount and dial again.");
      }
      if (amount > context.availableLoanLimit) {
        return end("Amount exceeds your eligible limit. Please dial again.");
      }
      return continueSession(
          `Choose repayment period for UGX ${amount}:\n` +
          "1. 1 Month\n2. 3 Months\n3. 6 Months");
    }
    if (inputs.length === 3 && /^[123]$/.test(inputs[2])) {
      return continueSession("Enter your 4-digit USSD PIN to confirm:");
    }
    const amount = Number(inputs[1]);
    if (inputs.length !== 4 || !/^[123]$/.test(inputs[2]) ||
        !pinIsValid(inputs[3]) || !Number.isSafeInteger(amount) ||
        amount <= 0) {
      return end("Invalid loan request. Please dial again.");
    }
    const verified = await verifyPin(memberId, inputs[3]);
    if (verified !== "valid") {
      return pinFailure(verified);
    }
    return createLoanRequest({
      sessionId,
      account,
      amount,
      termMonths: {"1": 1, "2": 3, "3": 6}[inputs[2]],
    });
  }

  if (option === "4") {
    if (inputs.length === 1) {
      return continueSession("Enter your 4-digit USSD PIN:");
    }
    if (inputs.length !== 2 || !pinIsValid(inputs[1])) {
      return end("Invalid PIN. Please dial again.");
    }
    const verified = await verifyPin(memberId, inputs[1]);
    if (verified !== "valid") {
      return pinFailure(verified);
    }
    const context = await getMemberContext(account);
    return end(`Mini Statement\n${formatStatement(buildStatement(context))}`);
  }

  if (option === "5") {
    if (inputs.length === 1) {
      return continueSession("Enter your current 4-digit USSD PIN:");
    }
    if (!inputs.slice(1).every(pinIsValid) || inputs.length > 4) {
      return end("Invalid PIN. Please dial again.");
    }
    if (inputs.length === 2) {
      const verified = await verifyPin(memberId, inputs[1]);
      return verified === "valid" ?
        continueSession("Enter your new 4-digit USSD PIN:") :
        pinFailure(verified);
    }
    if (inputs.length === 3) {
      return continueSession("Confirm your new 4-digit USSD PIN:");
    }
    if (inputs[2] !== inputs[3]) {
      return end("PINs did not match. Please dial again to change your PIN.");
    }
    // Each request carries the whole session, so the current PIN must be
    // checked again here, in the same transaction that saves the new one.
    const pinHash = await createPinHash(inputs[2]);
    const verified = await verifyPin(memberId, inputs[1], {pinHash});
    return verified === "valid" ?
      end("Your USSD PIN has been updated successfully.") :
      pinFailure(verified);
  }

  if (option === "6") {
    return handlePaymentReport({sessionId, account, inputs, kind: "repayment"});
  }

  return end("Invalid menu selection. Please dial again.");
}

/**
 * Handles one USSD callback. Used by the Firebase function (index.js) and by
 * standalone.js, which runs the same code on other hosts (such as Vercel).
 * @param {object} req Express-style request.
 * @param {object} res Express-style response.
 * @return {Promise<void>}
 */
async function handleUssdRequest(req, res) {
  if (req.method !== "POST") {
    res.set("Allow", "POST");
    return responseText(res, end("POST requests only."), 405);
  }
  if (!hasValidKey(req, webhookSecret.value())) {
    logger.warn("USSD request rejected: missing or wrong key");
    return responseText(res, end("Unauthorized."), 403);
  }

  try {
    const body = parseBody(req);
    const text = body.text === undefined ? "" : String(body.text);
    if (text.length > 256) {
      return responseText(res, end("Invalid request. Please try again."));
    }
    const result = await handleSession({
      sessionId: String(body.sessionId || ""),
      phoneNumber: String(body.phoneNumber || ""),
      text,
    });
    return responseText(res, result);
  } catch (error) {
    logger.error("USSD request failed", {error: error.message});
    return responseText(
        res, end("We could not process your request. Please try again."));
  }
}

exports.handleUssdRequest = handleUssdRequest;
// Cloud Functions settings, used by index.js.
exports.webhookOptions = {
  cors: LOCAL_ORIGINS,
  maxInstances: 10,
  secrets: [mobileMoneyToken, webhookSecret],
};

// Exported for tests only.
exports.normalizePhone = normalizePhone;
exports.LOCAL_ORIGINS = LOCAL_ORIGINS;
