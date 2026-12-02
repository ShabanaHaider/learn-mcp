// Creates (or updates) the Hyperdrive configuration for the live server, and writes its id into
// wrangler.jsonc for you.
//
//   npm run hyperdrive:create   first time: makes "learn-mcp-step-06" in your Cloudflare account
//   npm run hyperdrive:update   after npm run db:app-role production made a new password
//
// It reads the connector's step-06 connection string from .secrets/app-production.url and
// passes it straight to Wrangler (no shell, no screen), so the password is never printed and
// Windows can't split the "&" or "?" in it. Query caching is turned OFF (--caching-disabled):
// a cache keyed only on the SQL text doesn't know which company is set, so it could hand one
// company another company's rows (book lesson 19.9).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { appUrl } from "./database-url.mjs";

const NAME = "learn-mcp-step-06";
const PLACEHOLDER = "PASTE-YOUR-HYPERDRIVE-ID-HERE";
const mode = process.argv[2] === "update" ? "update" : "create";

// Wrangler's own program file, run with this same Node.js (no shell, so Windows can't mangle the arguments).
const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const configPath = fileURLToPath(new URL("../wrangler.jsonc", import.meta.url));
const config = readFileSync(configPath, "utf8");
const connection = `--connection-string=${appUrl("production")}`;

// Wrangler runs on its own screen (so it can use your saved Cloudflare login). Its messages
// show the Hyperdrive id, never our arguments, so the password isn't printed.
function run(args) {
  execFileSync(process.execPath, [wrangler, ...args], { stdio: "inherit" });
}

// Finds the id of our Hyperdrive configuration in Wrangler's list (a table of ids and names).
function findId() {
  const list = execFileSync(process.execPath, [wrangler, "hyperdrive", "list"], { encoding: "utf8" });
  const line = list.split(/\r?\n/).find((l) => l.includes(NAME));
  return line?.match(/\b([0-9a-f]{32})\b/)?.[1];
}

if (mode === "create") {
  if (!config.includes(PLACEHOLDER)) {
    console.error("wrangler.jsonc already has a Hyperdrive id. To change the password it uses, run npm run hyperdrive:update.");
    process.exit(1);
  }
  run(["hyperdrive", "create", NAME, "--caching-disabled", "--update-config=false", connection]);
  const id = findId();
  if (!id) {
    console.error(`Hyperdrive was created, but I couldn't read its id. Copy the id Wrangler printed above into wrangler.jsonc in place of ${PLACEHOLDER}.`);
    process.exit(1);
  }
  writeFileSync(configPath, config.replace(PLACEHOLDER, id));
  console.log(`\nDone. Hyperdrive "${NAME}" (caching off) is created, and its id ${id} is now in wrangler.jsonc.`);
} else {
  const id = config.match(/"binding":\s*"HYPERDRIVE",\s*"id":\s*"([0-9a-f]{32})"/)?.[1];
  if (!id) {
    console.error("wrangler.jsonc has no Hyperdrive id yet. Run npm run hyperdrive:create first.");
    process.exit(1);
  }
  run(["hyperdrive", "update", id, "--caching-disabled", connection]);
  console.log(`\nDone. Hyperdrive ${id} now uses the new password (caching still off).`);
}
