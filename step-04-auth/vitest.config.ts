// Runs the tests inside Cloudflare's real Workers runtime (workerd), using our wrangler config.
// The tests get their own empty, local KV and D1 (never your real Cloudflare data), a test
// secret, and http://localhost as the server's address.
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

export default defineConfig(async () => {
  // Read Better Auth's tables from migrations/ here (in Node.js), so the setup file can create
  // them in the test D1 database before each test file runs.
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-secret-only-for-automated-tests-0123456789",
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/apply-migrations.ts"] },
  };
});
