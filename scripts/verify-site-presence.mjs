import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import dotenv from "dotenv";

// Credentials remain in memory. The test itself always creates and removes
// a unique sharda_presence_test_* database, independent of MONGO_DB_NAME.
let settings = {};
try { settings = dotenv.parse(readFileSync(new URL("../.env", import.meta.url))); }
catch (error) { if (error.code !== "ENOENT") throw error; }
const uri = process.env.PRESENCE_TEST_MONGO_URI || process.env.MONGO_URI || settings.MONGO_URI;
if (!uri) throw new Error("Set PRESENCE_TEST_MONGO_URI to a MongoDB replica-set connection string.");
const child = spawn(process.execPath, ["--import", "tsx", "--test", "tests/siteAnalytics.integration.test.ts"], {
  cwd: new URL("..", import.meta.url),
  env: { ...process.env, PRESENCE_TEST_MONGO_URI: uri },
  stdio: "inherit",
});
child.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
child.on("exit", (code) => { process.exitCode = code ?? 1; });
