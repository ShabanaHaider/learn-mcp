// Runs the tests inside Cloudflare's real Workers runtime (workerd), using our wrangler config.
// The tests get their own empty, local D1 (never your real sign-in data), a test secret, and
// http://localhost as the server's address.
//
// The sales data needs a real Postgres: your Neon step-20-dev branch (never step-20, the
// branch being graded), with BOTH tenant databases on it: the shared one (neondb) and the
// dedicated one (stockroom_dedicated_1). Connections, with the same two roles as in production:
//   HYPERDRIVE              the Worker's connection to the shared database, as stockroom_app
//   HYPERDRIVE_DEDICATED_1  the Worker's connection to the dedicated database, as stockroom_app
//                           (both from .secrets/app-dev.url; locally there is no real Hyperdrive
//                           in between: the Worker connects straight to Neon)
//   DATABASE_URL            the owner (.dev.vars), used only by the tests themselves to set up
//                           test companies, clean up, and run the role check. The Worker never sees it.
// Before the tests start, the migrations are applied to every tenant database (npm run db:migrate),
// which also creates the dedicated database if it doesn't exist yet.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

// Step 17: a value from .dev.vars on your computer, or from the environment (CI has no .dev.vars:
// the workflow sets DATABASE_URL for its throwaway database, see .github/workflows/step-20-ci.yml).
function readDevVar(name: string): string {
  const line = existsSync(".dev.vars")
    ? readFileSync(".dev.vars", "utf8").split(/\r?\n/).find((l) => l.trim().startsWith(`${name}=`))
    : undefined;
  if (line) return line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
  const fromEnv = process.env[name];
  if (fromEnv) return fromEnv;
  throw new Error(`${name} is missing from .dev.vars (see .dev.vars.example).`);
}

export default defineConfig(async () => {
  // Read Better Auth's tables from migrations/ here (in Node.js), so the setup file can create
  // them in the test D1 database before each test file runs.
  const migrations = await readD1Migrations("./migrations");
  // Bring the Postgres database up to date; this stops with a clear message if .dev.vars has
  // no DATABASE_URL.
  execFileSync(process.execPath, ["scripts/migrate.mjs"], { stdio: "inherit" });
  if (!existsSync(".secrets/app-dev.url")) {
    throw new Error("The connector role has no password on your dev branch yet. Run: npm run db:app-role dev");
  }
  // The local address of the HYPERDRIVE binding, the same variable npm run dev sets (scripts/dev.mjs).
  // It is set for this test run only.
  const app = readFileSync(".secrets/app-dev.url", "utf8").trim();
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = app;
  const tenantDatabases = readFileSync("./db/tenant-databases.json", "utf8");
  // Step 08: the sample policy documents, { folder: { document: text } }, so the tests can load
  // them into test companies (the Worker can't read files).
  const policies: Record<string, Record<string, string>> = {};
  for (const folder of readdirSync("./policies")) {
    policies[folder] = {};
    for (const file of readdirSync(`./policies/${folder}`).filter((f) => f.endsWith(".md"))) {
      policies[folder][file.replace(/\.md$/, "")] = readFileSync(`./policies/${folder}/${file}`, "utf8");
    }
  }
  for (const d of JSON.parse(tenantDatabases).dedicated as { binding: string; database: string }[]) {
    const url = new URL(app);
    url.pathname = `/${d.database}`;
    process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${d.binding}`] = url.toString();
  }
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // Step 08: never reach Cloudflare from the tests. The AI binding always runs remotely, so
        // without this the tests would need a Cloudflare login and spend your Workers AI allowance.
        // The tests use the offline test embedder instead (EMBEDDINGS: "test" below).
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // The SQL that copies the demo company into a test company (the same file npm run db:seed uses).
            TEST_SEED_SQL: readFileSync("./db/seed/copy-demo-company.sql", "utf8"),
            // The role check (the same file npm run db:check uses).
            TEST_ROLE_CHECK_SQL: readFileSync("./db/checks/roles.sql", "utf8"),
            // The list of dedicated databases, so a test can check src/db.ts knows the same ones.
            TEST_TENANT_DATABASES: tenantDatabases,
            // Step 08: the policies, the question set, and the OFFLINE test embedder, so the tests
            // never call Workers AI (no network, no cost, the same numbers every run).
            TEST_POLICIES: JSON.stringify(policies),
            TEST_EVAL_SET: readFileSync("./evals/retrieval.json", "utf8"),
            // Step 17: the committed tool list and the 30-prompt eval set, so tests can check the code still matches them.
            TEST_TOOLS_SNAPSHOT: readFileSync("./evals/tools.snapshot.json", "utf8"),
            TEST_EVAL_PROMPTS: readFileSync("./evals/prompts.json", "utf8"),
            EMBEDDINGS: "test",
            DATABASE_URL: readDevVar("DATABASE_URL"),
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-secret-only-for-automated-tests-0123456789",
            // Step 16: seals the confirmations of dangerous tools. A different test-only value.
            CONFIRM_SECRET: "test-confirm-secret-only-for-automated-tests-9876543210",
            // Step 18: signs event cursors. Another test-only value, different from the other two.
            EVENTS_SECRET: "test-events-secret-only-for-automated-tests-5555555555",
            // Step 20: the tests run companies on the "team" plan by default, so the older suites are never stopped by a usage
            // limit; tests/billing.test.ts puts the company it tests on another plan on purpose. The Stripe key starts with
            // sk_test_mock, which makes src/stripe.ts make fake Checkout sessions without any network; the webhook secret is
            // only used to sign the test's own webhook calls.
            DEFAULT_PLAN: "team",
            UPGRADES: "on",
            STRIPE_SECRET_KEY: "sk_test_mock_only_for_automated_tests",
            STRIPE_WEBHOOK_SECRET: "whsec_test_only_for_automated_tests_0123456789",
          },
        },
      }),
    ],
    // The test files share one dev database and some check the whole database (the role check),
    // so they run one after another rather than side by side.
    // Every query travels to Neon and back (from Pakistan to the Neon region), so a test that
    // makes many queries, like the 20 turns on one pooled connection, can take far longer than
    // vitest's default 5 seconds. Allow up to 2 minutes per test and per setup step.
    test: {
      setupFiles: ["./tests/apply-migrations.ts"],
      fileParallelism: false,
      testTimeout: 120_000,
      hookTimeout: 120_000,
    },
  };
});
