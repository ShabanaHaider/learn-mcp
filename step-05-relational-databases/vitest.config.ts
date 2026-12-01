// Runs the tests inside Cloudflare's real Workers runtime (workerd), using our wrangler config.
// The tests get their own empty, local D1 (never your real sign-in data), a test secret, and
// http://localhost as the server's address.
//
// The sales data is different: the tests need a real Postgres, so they use DATABASE_URL from
// .dev.vars, which should be your Neon *dev* branch (never step-05, the branch being graded).
// Before the tests start, the migrations are applied to it (npm run db:migrate). Each test
// run creates its own test companies and deletes their rows again at the end.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

export default defineConfig(async () => {
  // Read Better Auth's tables from migrations/ here (in Node.js), so the setup file can create
  // them in the test D1 database before each test file runs.
  const migrations = await readD1Migrations("./migrations");
  // Bring the Postgres database up to date; this stops with a clear message if .dev.vars has
  // no DATABASE_URL.
  execFileSync(process.execPath, ["scripts/migrate.mjs"], { stdio: "inherit" });
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // The SQL that copies the demo company into a test company (the same file npm run db:seed uses).
            TEST_SEED_SQL: readFileSync("./db/seed/copy-demo-company.sql", "utf8"),
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-secret-only-for-automated-tests-0123456789",
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/apply-migrations.ts"] },
  };
});
