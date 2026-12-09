// Starts the Functions and Firestore emulators and runs e2e-emulator.js
// against them. Used by `npm run test:emulator`.
const {spawnSync} = require("node:child_process");
const path = require("node:path");

const env = {...process.env};
// Set by `npm --prefix functions ...`; it would make npx look in the wrong
// folder once we move to the project root.
delete env.npm_config_prefix;

const windows = process.platform === "win32";
// --standalone tests standalone.js, which needs only Firestore.
const standalone = process.argv.includes("--standalone");
const script = "node functions/test/e2e-emulator.js" +
  (standalone ? " --standalone" : "");
const result = spawnSync(windows ? "npx.cmd" : "npx", [
  "--yes", "firebase-tools", "emulators:exec",
  "--only", standalone ? "firestore" : "functions,firestore",
  "--project", "demo-imara",
  windows ? `"${script}"` : script,
], {
  cwd: path.join(__dirname, "../.."),
  env,
  stdio: "inherit",
  shell: windows,
});
process.exit(result.status === null ? 1 : result.status);
