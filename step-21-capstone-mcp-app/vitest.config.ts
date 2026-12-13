// Runs the tests inside Cloudflare's real Workers runtime (workerd), using our wrangler config.
// The tests get their own empty, local D1 (never your real sign-in data), test secrets, and
// http://localhost as the server's address.
//
// The inventory data needs a real Postgres: your Neon step-21-dev branch (never step-21, the
// live branch). Two connections, with the same two roles as in production:
//   HYPERDRIVE    the Worker's connection, as stockroom_app (from .secrets/app-dev.url; locally
//                 there is no real Hyperdrive in between: the Worker connects straight to Neon)
//   DATABASE_URL  the owner (.dev.vars), used only by the tests themselves to set up test
//                 companies, clean up, and run the role check. The Worker never sees it.
// Before the tests start, the migrations are applied (npm run db:migrate).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

// Step 17: a value from .dev.vars on your computer, or from the environment (CI has no .dev.vars:
// the workflow sets DATABASE_URL for its throwaway database, see .github/workflows/step-21-ci.yml).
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
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // Never reach Cloudflare from the tests: everything runs locally.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // The sample company (the same file npm run db:seed uses), with $1 = the company.
            TEST_SEED_SQL: readFileSync("./db/seed/sample-company.sql", "utf8"),
            // The role check (the same file npm run db:check uses).
            TEST_ROLE_CHECK_SQL: readFileSync("./db/checks/roles.sql", "utf8"),
            // The committed tool list and the eval prompts, so tests can check the code still matches them.
            TEST_TOOLS_SNAPSHOT: readFileSync("./evals/tools.snapshot.json", "utf8"),
            TEST_EVAL_PROMPTS: readFileSync("./evals/prompts.json", "utf8"),
            DATABASE_URL: readDevVar("DATABASE_URL"),
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-secret-only-for-automated-tests-0123456789",
            // Step 16: seals the confirmations of dangerous tools. A different test-only value.
            CONFIRM_SECRET: "test-confirm-secret-only-for-automated-tests-9876543210",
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
