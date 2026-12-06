/* eslint-disable require-jsdoc */
// The web admin saves member numbers and the USSD webhook looks them up, so
// both must turn a phone number into exactly the same text.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const Module = require("node:module");

function loadFunctionsNormalizer() {
  const originalLoad = Module._load;
  const stub = {
    "firebase-admin/app": {getApps: () => [{}]},
    "firebase-admin/firestore": {getFirestore: () => ({})},
    "firebase-functions/v2/https": {onRequest: () => () => {}},
    "firebase-functions": {logger: {}},
    "firebase-functions/params": {defineSecret: () => ({value: () => ""})},
  };
  Module._load = function(request, ...rest) {
    return stub[request] || originalLoad.call(this, request, ...rest);
  };
  try {
    return require("../ussd").normalizePhone;
  } finally {
    Module._load = originalLoad;
  }
}

const CASES = [
  ["+256712345678", "+256712345678"],
  ["256712345678", "+256712345678"],
  ["0712345678", "+256712345678"],
  ["712345678", "+256712345678"],
  ["+256 712 345 678", "+256712345678"],
  ["0712 345 678", "+256712345678"],
  ["+256-712-345-678", "+256712345678"],
  ["+256 (0) 712 345 678", "+256712345678"],
  ["00256712345678", "+256712345678"],
  ["  0772000111  ", "+256772000111"],
  ["0392123456", "+256392123456"],
  ["", ""],
  [null, ""],
  ["0712 345 67", ""],
  ["07123456789", ""],
  ["+1 555 123 4567", ""],
  ["0612345678", ""],
  ["07l2345678", ""],
  ["0712345678; drop", ""],
];

test("both normalizers give the expected answer", async () => {
  const forFunctions = loadFunctionsNormalizer();
  const {normalizePhone: forWeb} = await import(pathToFileURL(
      path.join(__dirname, "../../web/src/phone.js")).href);
  for (const [input, expected] of CASES) {
    assert.equal(forFunctions(input), expected, `functions: ${input}`);
    assert.equal(forWeb(input), expected, `web: ${input}`);
  }
});

test("both normalizers agree on random input", async () => {
  const forFunctions = loadFunctionsNormalizer();
  const {normalizePhone: forWeb} = await import(pathToFileURL(
      path.join(__dirname, "../../web/src/phone.js")).href);
  const alphabet = "0123456789 +-()7300256";
  for (let i = 0; i < 5000; i++) {
    let input = "";
    const length = Math.floor(Math.random() * 18);
    for (let j = 0; j < length; j++) {
      input += alphabet[Math.floor(Math.random() * alphabet.length)];
    }
    assert.equal(forFunctions(input), forWeb(input), JSON.stringify(input));
  }
});
