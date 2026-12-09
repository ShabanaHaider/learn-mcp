// The extra bindings the test setup adds (see vitest.config.ts), so TypeScript knows about them.
import type { D1Migration } from "cloudflare:test";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      TEST_SEED_SQL: string;
      TEST_ROLE_CHECK_SQL: string;
      TEST_TENANT_DATABASES: string; // db/tenant-databases.json, as text
      TEST_POLICIES: string; // policies/<folder>/<document>.md, as JSON text
      TEST_EVAL_SET: string; // evals/retrieval.json, as text
      TEST_TOOLS_SNAPSHOT: string; // evals/tools.snapshot.json, as text
      TEST_EVAL_PROMPTS: string; // evals/prompts.json, as text
      DATABASE_URL: string; // the OWNER connection, for test setup only; the Worker never has it
    }
  }
}
