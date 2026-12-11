// Creates (or updates) the Hyperdrive configurations for the live server, one per tenant
// database, and writes their ids into wrangler.jsonc for you.
//
//   npm run hyperdrive:create   first time: makes "learn-mcp-step-19" (the shared database) and
//                               "learn-mcp-step-19-dedicated-1" (the dedicated database)
//   npm run hyperdrive:update   after npm run db:app-role production made a new password
//
// Both log in as stockroom_app (.secrets/app-production.url), each to its own database on the
// step-19 branch. The connection string goes straight to Wrangler (no shell, no screen), so the
// password is never printed and Windows can't split the "&" or "?" in it. Query caching is OFF
// (--caching-disabled): a cache keyed only on the SQL text doesn't know which company is set,
// so it could hand one company another company's rows (book lesson 19.9).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { appUrl, DEDICATED, withDatabase } from "./database-url.mjs";

const mode = process.argv[2] === "update" ? "update" : "create";
// Step 18: "npm run hyperdrive:create:staging" does the same for the staging environment: Hyperdrive
// names carry "-staging", the connector string comes from .secrets/app-staging.url (the step-19-staging
// branch), and the ids go into the "staging" block of wrangler.jsonc.
const envName = process.argv[3] === "staging" ? "staging" : "production";
const staging = envName === "staging";
const app = appUrl(envName);
const nameFor = (base) => (staging ? base.replace("learn-mcp-step-19", "learn-mcp-step-19-staging") : base);
// One entry per binding in wrangler.jsonc: its Hyperdrive name, the placeholder its id replaces,
// and the connector's connection string for its database.
const configs = [
  { binding: "HYPERDRIVE", name: nameFor("learn-mcp-step-19"), placeholder: staging ? "PASTE-YOUR-STAGING-HYPERDRIVE-ID-HERE" : "PASTE-YOUR-HYPERDRIVE-ID-HERE", url: app },
  ...DEDICATED.map((d, i) => ({
    binding: d.binding,
    name: nameFor(d.hyperdrive),
    placeholder: `PASTE-YOUR-${staging ? "STAGING-" : ""}${i === 0 ? "DEDICATED-HYPERDRIVE" : d.binding}-ID-HERE`,
    url: withDatabase(app, d.database),
  })),
];

// Wrangler's own program file, run with this same Node.js (no shell, so Windows can't mangle the arguments).
const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const configPath = fileURLToPath(new URL("../wrangler.jsonc", import.meta.url));

// Wrangler runs on its own screen (so it can use your saved Cloudflare login). Its messages
// show the Hyperdrive id, never our arguments, so the password isn't printed.
// If Wrangler fails, Node's own error would repeat the whole command line, password included, so
// we stop with a short message instead (Wrangler's own error is already on the screen above).
function run(args) {
  try {
    execFileSync(process.execPath, [wrangler, ...args], { stdio: "inherit" });
  } catch {
    console.error("\nWrangler failed: see its error above. Nothing more was changed.");
    process.exit(1);
  }
}

// Finds the id of a Hyperdrive configuration by its exact name in Wrangler's list (a table).
function findId(name) {
  const list = execFileSync(process.execPath, [wrangler, "hyperdrive", "list"], { encoding: "utf8" });
  const line = list.split(/\r?\n/).find((l) => l.split(/[\s│|]+/).includes(name));
  return line?.match(/\b([0-9a-f]{32})\b/)?.[1];
}

// The id written in wrangler.jsonc for a binding, if it isn't a placeholder any more.
function currentId(config, binding) {
  // Production's bindings are above the "env" block of wrangler.jsonc, staging's are inside it.
  const at = config.indexOf('"env"');
  config = staging ? config.slice(at) : config.slice(0, at);
  return config.match(new RegExp(`"binding":\\s*"${binding}",\\s*"id":\\s*"([0-9a-f]{32})"`))?.[1];
}

for (const c of configs) {
  const config = readFileSync(configPath, "utf8");
  if (mode === "create") {
    if (!config.includes(c.placeholder)) {
      console.log(`${c.binding}: wrangler.jsonc already has an id, so I'm leaving it. (To change its password, use npm run hyperdrive:update.)`);
      continue;
    }
    run(["hyperdrive", "create", c.name, "--caching-disabled", "--update-config=false", `--connection-string=${c.url}`]);
    const id = findId(c.name);
    if (!id) {
      console.error(`Hyperdrive "${c.name}" was created, but I couldn't read its id. Copy the id Wrangler printed above into wrangler.jsonc in place of ${c.placeholder}.`);
      process.exit(1);
    }
    writeFileSync(configPath, config.replace(c.placeholder, id));
    console.log(`\n${c.binding}: Hyperdrive "${c.name}" (caching off) is created, and its id ${id} is now in wrangler.jsonc.\n`);
  } else {
    const id = currentId(config, c.binding);
    if (!id) {
      console.error(`${c.binding}: wrangler.jsonc has no Hyperdrive id yet. Run npm run hyperdrive:create first.`);
      process.exit(1);
    }
    run(["hyperdrive", "update", id, "--caching-disabled", `--connection-string=${c.url}`]);
    console.log(`\n${c.binding}: Hyperdrive ${id} now uses the new password (caching still off).\n`);
  }
}
