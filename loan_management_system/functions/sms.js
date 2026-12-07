/* eslint-disable require-jsdoc */
// SMS to members through Africa's Talking: loan decisions and repayment
// reminders. Without AT_USERNAME and AT_API_KEY nothing is sent.
//   AT_USERNAME        "sandbox" for the free test account (messages show in
//                      the Africa's Talking simulator, not on real phones),
//                      or the live app's username (each SMS is charged)
//   AT_API_KEY         the API key of that account
//   AT_SMS_SENDER_ID   optional approved sender ID or short code
//   SMS_DAILY_LIMIT    most reminders one run may send (default 200)
// Every message is logged in smsLog/{id} before it is sent, so a retried
// request or cron run never texts a member twice about the same thing.
const {FieldValue} = require("firebase-admin/firestore");
const {normalizePhone} = require("./phone");

const SACCO_NAME = process.env.SACCO_NAME || "Imara SACCO";
const LIVE_URL = "https://api.africastalking.com/version1/messaging";
const SANDBOX_URL = "https://api.sandbox.africastalking.com/version1/messaging";
const REMIND_DAYS_BEFORE = 3;
// Uganda (East Africa Time) is UTC+3 all year.
const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;
// Africa's Talking recipient status codes that mean accepted for delivery.
const ACCEPTED_CODES = new Set([100, 101, 102]);
const NOT_SET_UP = "SMS is not set up";

function smsConfig() {
  const username = process.env.AT_USERNAME;
  const apiKey = process.env.AT_API_KEY;
  if (!username || !apiKey) {
    return null;
  }
  return {
    username,
    apiKey,
    from: process.env.AT_SMS_SENDER_ID || "",
    url: username === "sandbox" ? SANDBOX_URL : LIVE_URL,
  };
}

// One SMS. Returns {status: "sent" | "failed" | "skipped", detail}.
async function sendSms(to, message) {
  const config = smsConfig();
  if (!config) {
    return {status: "skipped", detail: NOT_SET_UP};
  }
  const body = new URLSearchParams({username: config.username, to, message});
  if (config.from) {
    body.set("from", config.from);
  }
  let response;
  try {
    response = await fetch(config.url, {
      method: "POST",
      headers: {
        "apiKey": config.apiKey,
        "Accept": "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    return {status: "failed", detail: `Could not reach Africa's Talking`};
  }
  const text = await response.text();
  if (response.status !== 201 && response.status !== 200) {
    return {
      status: "failed",
      detail: `Africa's Talking returned ${response.status}: ` +
        text.slice(0, 120),
    };
  }
  let data = {};
  try {
    data = JSON.parse(text);
  } catch (error) {
    // Accepted, but not the JSON we asked for: count it as sent.
    return {status: "sent", detail: text.slice(0, 120)};
  }
  const result = data.SMSMessageData || {};
  const recipient = Array.isArray(result.Recipients) ?
    result.Recipients[0] : undefined;
  if (!recipient) {
    // For example "InsufficientBalance" or an invalid number.
    return {
      status: "failed",
      detail: String(result.Message || "No recipient accepted").slice(0, 120),
    };
  }
  const accepted = recipient.status === "Success" ||
    ACCEPTED_CODES.has(Number(recipient.statusCode));
  return {
    status: accepted ? "sent" : "failed",
    detail: String(recipient.status || result.Message || "").slice(0, 120),
    messageId: String(recipient.messageId || ""),
  };
}

// Claims smsLog/{logId}, sends, and records the outcome. A failed message
// may be tried again; a sent (or sending) one never is.
async function sendOnce(db, logId, fields, phone, message) {
  if (!smsConfig()) {
    return {status: "skipped", detail: NOT_SET_UP};
  }
  const logRef = db.collection("smsLog").doc(logId);
  let claimed = false;
  await db.runTransaction(async (transaction) => {
    claimed = false;
    const snapshot = await transaction.get(logRef);
    if (snapshot.exists && snapshot.data().status !== "failed") {
      return;
    }
    transaction.set(logRef, {
      ...fields,
      phone,
      message,
      status: "sending",
      createdAt: FieldValue.serverTimestamp(),
    });
    claimed = true;
  });
  if (!claimed) {
    return {status: "skipped", detail: "Already sent"};
  }
  const result = await sendSms(phone, message);
  await logRef.update({
    status: result.status,
    detail: result.detail || "",
    messageId: result.messageId || "",
    sentAt: FieldValue.serverTimestamp(),
  });
  return result;
}

async function memberPhone(db, memberId) {
  const member = await db.collection("members").doc(String(memberId)).get();
  return member.exists ? normalizePhone(member.data().phone) : "";
}

function money(amount) {
  return `UGX ${Math.round(Number(amount) || 0)}`;
}

function eatDate(date) {
  return new Date(date.getTime() + EAT_OFFSET_MS).toISOString().slice(0, 10);
}

function addDays(isoDate, days) {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function unpaid(item) {
  return Math.max(0, (Number(item.payment) || 0) - (Number(item.paid) || 0));
}

// Texts the member that their loan was approved or rejected.
async function notifyLoanDecision(db, loanId) {
  const snapshot = await db.collection("loans").doc(String(loanId)).get();
  if (!snapshot.exists) {
    return {status: "failed", detail: "Loan not found"};
  }
  const loan = snapshot.data();
  if (loan.status !== "active" && loan.status !== "rejected") {
    return {status: "skipped", detail: "Loan has no decision yet"};
  }
  const phone = await memberPhone(db, loan.memberId);
  if (!phone) {
    return {status: "failed", detail: "Member has no valid phone number"};
  }
  let message;
  if (loan.status === "active") {
    const first = (loan.schedule || [])[0];
    message = `${SACCO_NAME}: Your loan of ${money(loan.amount)} is ` +
      "approved." + (first ?
      ` First payment ${money(first.payment)} due ${first.dueDate}.` : "") +
      " After paying, report it on USSD, option 6.";
  } else {
    message = `${SACCO_NAME}: Your loan request of ${money(loan.amount)} ` +
      "was not approved. Please contact the SACCO for details.";
  }
  return sendOnce(db, `loan_${snapshot.id}_${loan.status}`,
      {type: "loan_decision", loanId: snapshot.id,
        memberId: loan.memberId}, phone, message);
}

// What, if anything, to remind a borrower about today: the first overdue
// instalment, else the next one due within REMIND_DAYS_BEFORE days.
function reminderFor(loan, today) {
  const open = (loan.schedule || []).filter((item) => unpaid(item) > 0);
  const overdue = open.filter((item) => String(item.dueDate) < today);
  if (overdue.length) {
    const total = overdue.reduce((sum, item) => sum + unpaid(item), 0);
    return {
      kind: "overdue",
      number: overdue[0].number,
      message: `${SACCO_NAME}: Your loan payment of ${money(total)} is ` +
        "overdue. Please pay as soon as you can, then report it on USSD, " +
        "option 6.",
    };
  }
  const soon = open.find((item) => String(item.dueDate) >= today &&
    String(item.dueDate) <= addDays(today, REMIND_DAYS_BEFORE));
  if (soon) {
    return {
      kind: "due",
      number: soon.number,
      message: `${SACCO_NAME}: Reminder: your loan payment of ` +
        `${money(unpaid(soon))} is due ${soon.dueDate}. After paying, ` +
        "report it on USSD, option 6.",
    };
  }
  return null;
}

// Daily job: one reminder per instalment before it is due, and one notice
// when it becomes overdue. Days the job did not run are caught up.
async function sendDueReminders(db, now = new Date()) {
  const today = eatDate(now);
  const limit = Number(process.env.SMS_DAILY_LIMIT || 200);
  const summary = {date: today, loans: 0, sent: 0, failed: 0, skipped: 0};
  if (!smsConfig()) {
    return {...summary, detail: NOT_SET_UP};
  }
  const loans = await db.collection("loans")
      .where("status", "==", "active").get();
  for (const doc of loans.docs) {
    summary.loans += 1;
    const reminder = reminderFor(doc.data(), today);
    if (!reminder) {
      continue;
    }
    if (summary.sent + summary.failed >= limit) {
      summary.skipped += 1;
      continue;
    }
    const phone = await memberPhone(db, doc.data().memberId);
    if (!phone) {
      summary.failed += 1;
      continue;
    }
    const result = await sendOnce(db,
        `loan_${doc.id}_i${reminder.number}_${reminder.kind}`,
        {type: `reminder_${reminder.kind}`, loanId: doc.id,
          memberId: doc.data().memberId}, phone, reminder.message);
    summary[result.status] += 1;
  }
  return summary;
}

module.exports = {sendSms, notifyLoanDecision, sendDueReminders, reminderFor};
