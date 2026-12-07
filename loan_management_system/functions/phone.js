// Turns any way of writing a Ugandan number into +2567XXXXXXXX (or "" if it
// is not a valid number). Members are looked up and texted by this format.
// Keep in sync with web/src/phone.js (test/phone.test.js checks both).
/**
 * @param {string} phoneNumber A Ugandan number in any common format.
 * @return {string} +2567XXXXXXXX, or "" if it is not valid.
 */
function normalizePhone(phoneNumber) {
  const raw = String(phoneNumber || "").trim();
  if (!/^\+?[\d\s().-]+$/.test(raw)) {
    return "";
  }
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("00256")) {
    digits = digits.slice(5);
  } else if (digits.startsWith("256")) {
    digits = digits.slice(3);
  }
  if (digits.startsWith("0")) {
    digits = digits.slice(1);
  }
  return /^[37]\d{8}$/.test(digits) ? `+256${digits}` : "";
}

module.exports = {normalizePhone};
