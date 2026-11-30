// The extra binding the test setup adds (see vitest.config.ts), so TypeScript knows about it.
import type { D1Migration } from "cloudflare:test";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
