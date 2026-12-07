// Vercel cron entry point for repayment reminders (vercel.json). See
// notify.js.
module.exports = require("../notify").handleReminders;
