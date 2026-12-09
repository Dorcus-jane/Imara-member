/* eslint-disable require-jsdoc */
// SMS through Africa's Talking (sms.js), with Firestore in memory and the
// Africa's Talking API replaced by a fake fetch.
const {test, beforeEach, afterEach} = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const {createFakeFirestore} = require("./fakeFirestore");

const fake = createFakeFirestore();
const originalLoad = Module._load;
Module._load = function(request, ...rest) {
  return request === "firebase-admin/firestore" ?
    fake.firestoreModule : originalLoad.call(this, request, ...rest);
};
const sms = require("../sms");
Module._load = originalLoad;

const realFetch = global.fetch;
let sent = [];
let reply = () => ({status: 201, body: {SMSMessageData: {
  Message: "Sent to 1/1",
  Recipients: [{statusCode: 101, number: "+256712345678", status: "Success",
    cost: "UGX 0", messageId: "ATXid_1"}],
}}});

beforeEach(() => {
  fake.reset();
  sent = [];
  process.env.AT_USERNAME = "sandbox";
  process.env.AT_API_KEY = "test-key";
  delete process.env.AT_SMS_SENDER_ID;
  global.fetch = async (url, options) => {
    sent.push({url, headers: options.headers,
      body: Object.fromEntries(options.body)});
    const {status, body} = reply();
    return {status, text: async () => JSON.stringify(body)};
  };
  fake.seed("members", "m1", {name: "Grace Nakato", phone: "+256712345678"});
});

afterEach(() => {
  global.fetch = realFetch;
});

function seedLoan(id, fields) {
  fake.seed("loans", id, {memberId: "m1", amount: 300000, ...fields});
}

test("approval SMS goes to the member through the sandbox", async () => {
  seedLoan("l1", {status: "active", schedule: [
    {number: 1, dueDate: "2027-01-01", payment: 110000, paid: 0}]});
  const result = await sms.notifyLoanDecision(fake.db, "l1");
  assert.equal(result.status, "sent");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url,
      "https://api.sandbox.africastalking.com/version1/messaging");
  assert.equal(sent[0].headers.apiKey, "test-key");
  assert.equal(sent[0].body.username, "sandbox");
  assert.equal(sent[0].body.to, "+256712345678");
  assert.match(sent[0].body.message, new RegExp(
      "loan of UGX 300000 is approved\\. First payment UGX 110000 due " +
      "2027-01-01"));
  assert.ok(sent[0].body.message.length <= 160, sent[0].body.message);
  assert.equal(fake.get("smsLog", "loan_l1_active").status, "sent");
});

test("a decision is texted only once", async () => {
  seedLoan("l1", {status: "rejected"});
  assert.equal((await sms.notifyLoanDecision(fake.db, "l1")).status, "sent");
  const again = await sms.notifyLoanDecision(fake.db, "l1");
  assert.equal(again.status, "skipped");
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.message, /was not approved/);
});

test("a failed SMS is recorded and can be retried", async () => {
  seedLoan("l1", {status: "rejected"});
  reply = () => ({status: 201, body: {SMSMessageData: {
    Message: "InsufficientBalance", Recipients: []}}});
  const failed = await sms.notifyLoanDecision(fake.db, "l1");
  assert.equal(failed.status, "failed");
  assert.equal(failed.detail, "InsufficientBalance");
  assert.equal(fake.get("smsLog", "loan_l1_rejected").status, "failed");
  reply = () => ({status: 201, body: {SMSMessageData: {Recipients: [
    {statusCode: 101, status: "Success", messageId: "ATXid_2"}]}}});
  assert.equal((await sms.notifyLoanDecision(fake.db, "l1")).status, "sent");
});

test("live accounts use the live API and the sender ID", async () => {
  process.env.AT_USERNAME = "imara";
  process.env.AT_SMS_SENDER_ID = "IMARA";
  seedLoan("l1", {status: "rejected"});
  await sms.notifyLoanDecision(fake.db, "l1");
  assert.equal(sent[0].url, "https://api.africastalking.com/version1/messaging");
  assert.equal(sent[0].body.from, "IMARA");
});

test("without Africa's Talking settings nothing is sent or logged",
    async () => {
      delete process.env.AT_API_KEY;
      seedLoan("l1", {status: "rejected"});
      const result = await sms.notifyLoanDecision(fake.db, "l1");
      assert.equal(result.status, "skipped");
      assert.equal(sent.length, 0);
      assert.equal(fake.all("smsLog").length, 0);
    });

test("pending loans and missing phones are not texted", async () => {
  seedLoan("l1", {status: "pending"});
  assert.equal((await sms.notifyLoanDecision(fake.db, "l1")).status,
      "skipped");
  fake.seed("members", "m2", {name: "No Phone", phone: "n/a"});
  fake.seed("loans", "l2", {memberId: "m2", amount: 1, status: "rejected"});
  assert.equal((await sms.notifyLoanDecision(fake.db, "l2")).status,
      "failed");
  assert.equal((await sms.notifyLoanDecision(fake.db, "nope")).status,
      "failed");
  assert.equal(sent.length, 0);
});

test("reminders: 3 days before, then once when overdue", async () => {
  seedLoan("l1", {status: "active", schedule: [
    {number: 1, dueDate: "2026-12-10", payment: 110000, paid: 0},
    {number: 2, dueDate: "2027-01-10", payment: 110000, paid: 0}]});
  // 06:00 UTC on 7 Dec is 09:00 in Kampala.
  const day = (iso) => new Date(`${iso}T06:00:00Z`);
  let summary = await sms.sendDueReminders(fake.db, day("2026-12-06"));
  assert.equal(summary.sent, 0);
  summary = await sms.sendDueReminders(fake.db, day("2026-12-07"));
  assert.equal(summary.sent, 1);
  assert.match(sent[0].body.message, /UGX 110000 is due 2026-12-10/);
  summary = await sms.sendDueReminders(fake.db, day("2026-12-08"));
  assert.equal(summary.sent, 0);
  assert.equal(summary.skipped, 1);
  summary = await sms.sendDueReminders(fake.db, day("2026-12-11"));
  assert.equal(summary.sent, 1);
  assert.match(sent[1].body.message, /UGX 110000 is overdue/);
  await sms.sendDueReminders(fake.db, day("2026-12-12"));
  assert.equal(sent.length, 2);
});

test("partly paid instalments remind about what is left", async () => {
  seedLoan("l1", {status: "active", schedule: [
    {number: 1, dueDate: "2026-12-01", payment: 110000, paid: 100000},
    {number: 2, dueDate: "2026-12-05", payment: 110000, paid: 0}]});
  const reminder = sms.reminderFor(fake.get("loans", "l1"), "2026-12-07");
  assert.equal(reminder.kind, "overdue");
  assert.equal(reminder.number, 1);
  assert.match(reminder.message, /UGX 120000 is overdue/);
  assert.equal(sms.reminderFor({schedule: [
    {number: 1, dueDate: "2026-12-01", payment: 5, paid: 5}]}, "2026-12-07"),
  null);
});

test("reminders stop at SMS_DAILY_LIMIT", async () => {
  process.env.SMS_DAILY_LIMIT = "2";
  for (const id of ["a", "b", "c"]) {
    seedLoan(id, {status: "active", schedule: [
      {number: 1, dueDate: "2026-12-01", payment: 10, paid: 0}]});
  }
  const summary = await sms.sendDueReminders(fake.db,
      new Date("2026-12-07T06:00:00Z"));
  delete process.env.SMS_DAILY_LIMIT;
  assert.equal(summary.sent, 2);
  assert.equal(summary.skipped, 1);
});

test("reminders do nothing when SMS is not set up", async () => {
  delete process.env.AT_API_KEY;
  seedLoan("l1", {status: "active", schedule: [
    {number: 1, dueDate: "2026-12-01", payment: 10, paid: 0}]});
  const summary = await sms.sendDueReminders(fake.db,
      new Date("2026-12-07T06:00:00Z"));
  assert.equal(summary.detail, "SMS is not set up");
  assert.equal(summary.loans, 0);
  assert.equal(fake.all("smsLog").length, 0);
});
