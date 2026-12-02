// The role check: can anything skip row-level security on this branch? Runs db/checks/roles.sql
// as the owner and prints a tick or a cross for each rule.
//
//   npm run db:check                 your dev branch (.dev.vars)
//   $env:DATABASE_URL="..."; npm run db:check   another branch, such as step-06
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { databaseUrl, describeUrl } from "./database-url.mjs";

const sql = readFileSync(fileURLToPath(new URL("../db/checks/roles.sql", import.meta.url)), "utf8");
const url = databaseUrl();
console.log(`Database: ${describeUrl(url)}`);
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const { rows } = await client.query(sql);
  for (const r of rows) console.log(`${r.ok ? "  OK  " : "  FAIL"} ${r.check_name}${!r.ok && r.detail ? ` (${r.detail})` : ""}`);
  const owner = await client.query("SELECT current_user AS name, rolbypassrls FROM pg_roles WHERE rolname = current_user");
  console.log(
    `\nYou are connected as ${owner.rows[0].name}, the owner role (BYPASSRLS: ${owner.rows[0].rolbypassrls}). ` +
      "That's expected: it runs migrations and seeds, and the Worker never uses it.",
  );
  const failed = rows.filter((r) => !r.ok).length;
  console.log(failed ? `${failed} check(s) FAILED.` : `All ${rows.length} checks passed.`);
  if (failed) process.exitCode = 1;
} finally {
  await client.end();
}
