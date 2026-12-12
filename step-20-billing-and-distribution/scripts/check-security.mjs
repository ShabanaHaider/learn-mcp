// Step 16: the SECURITY CHECK. Reads the project's own files and fails (exit code 1) if one of these
// rules is broken. It runs before every `npm test` and any time with `npm run security:check`.
//
// Accounting picture: this is the month-end checklist the auditor runs on the books, not on the
// transactions. It can't prove the server is safe, but it stops the careless mistakes that cause most
// breaches: a secret pasted into a file, a token passed on to another service, a log line that prints
// a password.
//
// Rules:
//   1. No secret in a file that goes to GitHub (connection strings with passwords, webhook secrets,
//      tokens, private keys, API keys, a SECRET set to a real-looking value).
//   2. .dev.vars and .secrets/ are in .gitignore, and Git is not tracking them.
//   3. No token passthrough: the incoming Authorization header is read in ONE place (src/index.ts, to
//      verify it) and no code sends it, or any token, on to another service. (Step 20: src/stripe.ts may send the
//      server's own Stripe key to Stripe; it is the only file allowed to set an outgoing Authorization header.)
//   4. No log line prints a token, secret, password, cookie, connection string or Authorization header.
//   5. Only src/db.ts opens a database connection or sets the company; only src/auth.ts holds the sign-in keys.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const problems = [];
const fail = (rule, where, what) => problems.push(`  [rule ${rule}] ${where}: ${what}`);

function walk(dir, keep) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (["node_modules", ".wrangler", ".secrets", "dist", "generated", "coverage"].includes(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path, keep));
    else if (keep(path)) out.push(path);
  }
  return out;
}
const rel = (p) => relative(root, p).replaceAll("\\", "/");
const read = (p) => readFileSync(p, "utf8");

// ---- rule 1: no secret in a shareable file ------------------------------------------------------------
const shareable = walk(root, (p) => /\.(ts|tsx|js|mjs|json|jsonc|md|sql|sh|example)$/.test(p) || p.endsWith(".dev.vars.example"))
  .filter((p) => !/worker-configuration\.d\.ts$|package-lock\.json$/.test(p));
const PLACEHOLDER = /(password|example|replace|placeholder|\.\.\.|xxx|your|<|\$\{|hunter2|secret-pw|attacker)/i;
const SECRET_SHAPES = [
  [/\b(?:postgres(?:ql)?|mysql):\/\/[^\s:@/"'`]+:([^\s@/"'`]{4,})@/g, "a connection string with a password", (m) => m[1]],
  [/\bwhsec_[A-Za-z0-9+/=_-]{16,}/g, "a webhook secret", (m) => m[0]],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "a token (JWT)", (m) => m[0]],
  [/\bsk_(?:live|test)_[A-Za-z0-9]{10,}/g, "a Stripe key", (m) => m[0]],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, "a private key", (m) => m[0]],
  [/\bcfut_[A-Za-z0-9]{20,}|\bcf[A-Za-z]{0,3}_[A-Za-z0-9_-]{36,}/g, "a Cloudflare API token", (m) => m[0]],
  [/\b(?:BETTER_AUTH_SECRET|CONFIRM_SECRET)\s*[:=]\s*["']?([A-Za-z0-9+/=_-]{24,})["']?/g, "a real-looking secret value", (m) => m[1]],
];
for (const path of shareable) {
  // The tests use fake values on purpose (and say so); the security tests also build fake secrets to prove they are refused.
  if (/(^|\/)tests\//.test(rel(path)) || rel(path) === "scripts/check-security.mjs" || rel(path) === "vitest.config.ts") continue;
  const text = read(path);
  for (const [pattern, label, pick] of SECRET_SHAPES) {
    for (const match of text.matchAll(pattern)) {
      if (PLACEHOLDER.test(pick(match))) continue;
      fail(1, rel(path), `looks like ${label}. Move it to .dev.vars or a Wrangler secret and rotate it.`);
    }
  }
}
// The one place tests may hold a secret-shaped value: vitest.config.ts has the explicit test-only ones.
const vitestConfig = read(join(root, "vitest.config.ts"));
for (const match of vitestConfig.matchAll(/(BETTER_AUTH_SECRET|CONFIRM_SECRET):\s*"([^"]+)"/g)) {
  if (!/test/i.test(match[2])) fail(1, "vitest.config.ts", `${match[1]} must be an obviously test-only value`);
}

// ---- rule 2: git hygiene -------------------------------------------------------------------------------
const ignoreFiles = [join(root, ".gitignore"), join(root, "..", ".gitignore")].filter(existsSync).map(read).join("\n");
for (const needed of [".dev.vars", ".secrets/"]) {
  if (!ignoreFiles.split(/\r?\n/).some((line) => line.trim() === needed || line.trim() === `/${needed}`)) {
    fail(2, ".gitignore", `${needed} is not listed, so Git could upload it`);
  }
}
try {
  const tracked = execFileSync("git", ["ls-files", "--", ".dev.vars", ".secrets"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  if (tracked) fail(2, "git", `these secret files are tracked by Git: ${tracked.split("\n").join(", ")}`);
} catch {
  // Not inside a Git repository (for example a downloaded zip): nothing to check.
}

// ---- rules 3 and 4: tokens and logs ---------------------------------------------------------------------
const sources = walk(join(root, "src"), (p) => /\.(ts|tsx|js)$/.test(p));

// Removes "strings", `templates` and comments, so only identifiers are left to look at.
function codeOnly(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/`(?:\\.|[^`\\])*`/g, "``");
}

// Like codeOnly, but keeps quoted keys such as "Authorization": (comments are still removed).
function codeOnlyKeepKeys(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
}

for (const path of sources) {
  const name = rel(path);
  const text = read(path);
  const code = codeOnly(text);
  // rule 3: the Authorization header is read once, in index.ts, to verify the token.
  const reads = [...code.matchAll(/\.headers\.get\(\s*""\s*\)/g)]; // (strings are blanked, so look at the raw text below)
  void reads;
  for (const m of text.matchAll(/headers\.get\(\s*["']authorization["']\s*\)/gi)) {
    if (name !== "src/index.ts") fail(3, name, "reads the Authorization header; only src/index.ts may, to verify it");
    void m;
  }
  for (const m of code.matchAll(/\bauthInfo\s*\.\s*token\b|\bextra\s*\.\s*token\b/g)) fail(3, name, `uses the caller's token (${m[0]}): never pass a user's token on to another service`);
  // Any place that builds an outgoing request with an Authorization header.
  // Step 20: src/stripe.ts is the ONE exception. It sends the server's OWN Stripe test key to Stripe (never a user's token),
  // and nothing else in the Worker may call another service this way. Its other rules (3 and 4) still apply to it.
  if (name !== "src/stripe.ts")
  for (const m of codeOnlyKeepKeys(text).matchAll(/\bauthorization\s*:|["']authorization["']\s*:|headers\.(?:set|append)\(\s*["']authorization["']/gi)) {
    fail(3, name, `sets an Authorization header on a request (${m[0].trim()}): call other services with this server's own credentials, never the user's token`);
  }

  // rule 4: log lines. Find each console.<level>( ... ) call by counting brackets.
  for (const match of text.matchAll(/console\.(?:log|info|warn|error|debug)\s*\(/g)) {
    let depth = 0;
    let end = match.index + match[0].length - 1;
    for (; end < text.length; end++) {
      if (text[end] === "(") depth++;
      else if (text[end] === ")" && --depth === 0) break;
    }
    const call = codeOnly(text.slice(match.index, end + 1));
    const bad = call.match(/\b(token|accessToken|secret|password|authorization|cookie|connectionString|DATABASE_URL|BETTER_AUTH_SECRET|CONFIRM_SECRET|requestState|confirmation_token)\b/i);
    if (bad) {
      const line = text.slice(0, match.index).split("\n").length;
      fail(4, `${name}:${line}`, `a log line mentions "${bad[1]}". Logs may hold IDs and codes, never secrets.`);
    }
  }

  // rule 5: the database and the sign-in keys have one home each.
  if (name !== "src/db.ts" && /new\s+Client\s*\(|^import\s+(?!type\b)[^;]*from\s+["']pg["']/m.test(text)) fail(5, name, "opens a database connection; only src/db.ts may (use forTenant)");
  if (name !== "src/db.ts" && /set_config\s*\(/.test(text)) fail(5, name, "sets the company in the database; only src/db.ts may (forTenant)");
  if (name !== "src/auth.ts" && /BETTER_AUTH_SECRET/.test(codeOnly(text).replace(/""/g, "")) ) fail(5, name, "touches the sign-in secret; only src/auth.ts may");
}

if (problems.length > 0) {
  console.error(`\nSecurity check: ${problems.length} problem(s)\n${problems.join("\n")}\n`);
  process.exit(1);
}
console.log(`Security check passed: ${shareable.length} files read for secrets, ${sources.length} source files checked (rules 1 to 5).`);
