// The role check: can anything skip row-level security? Runs db/checks/roles.sql as the owner
// in EVERY tenant database (shared and dedicated) and prints a tick or a cross for each rule.
//
//   npm run db:check                 your dev branch (.dev.vars)
//   $env:DATABASE_URL="..."; npm run db:check   another branch, such as step-13
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { databaseUrl, describeUrl, tenantDatabases } from "./database-url.mjs";

const sql = readFileSync(fileURLToPath(new URL("../db/checks/roles.sql", import.meta.url)), "utf8");
let failed = 0;
let passed = 0;
for (const db of tenantDatabases(databaseUrl())) {
  console.log(`\n${db.label} database: ${describeUrl(db.url)}`);
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  try {
    const { rows } = await client.query(sql);
    for (const r of rows) console.log(`${r.ok ? "  OK  " : "  FAIL"} ${r.check_name}${!r.ok && r.detail ? ` (${r.detail})` : ""}`);
    failed += rows.filter((r) => !r.ok).length;
    passed += rows.filter((r) => r.ok).length;
  } finally {
    await client.end();
  }
}
console.log(
  "\nYou are connected as the owner role, which skips row-level security (BYPASSRLS). That's expected: " +
    "it runs migrations and seeds, and the Worker never uses it.",
);
console.log(failed ? `${failed} check(s) FAILED.` : `All ${passed} checks passed (in every tenant database).`);
if (failed) process.exitCode = 1;
