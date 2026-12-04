// Moves ONE company to the dedicated (enterprise) tier: from now on its data lives in its own
// database, stockroom_dedicated_1 (db/tenant-databases.json), reached through its own
// Hyperdrive binding, HYPERDRIVE_DEDICATED_1.
//
//   npm run tenant:dedicated you@example.com          the company of that person (deployed D1)
//   npm run tenant:dedicated you@example.com local    the same, in the local D1 (npm run dev)
//   npm run tenant:dedicated -- --org <companyId>
//
// What it does, as the owner role:
//   1. makes sure the dedicated database exists and has every migration (npm run db:migrate)
//   2. checks the company has no sales data in the shared database yet (moving existing data
//      between databases is a separate, careful job, so it refuses rather than hide it)
//   3. writes the company's row in the tenant directory (the shared database's tenants table)
//
// The Worker caches "where does this company live?" for up to 60 seconds, so the change shows
// within a minute. Then seed the company: npm run db:seed you@example.com
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { databaseUrl, DEDICATED } from "./database-url.mjs";
import { findCompany } from "./company.mjs";

const slot = DEDICATED[0]; // this bootcamp has one dedicated database; add more in db/tenant-databases.json
const { orgId, name } = findCompany(
  process.argv.slice(2),
  "Tell me which company: npm run tenant:dedicated you@example.com   (add the word local for the local server)",
);

// 1. The dedicated database exists and is up to date (the same migrations as the shared one).
execFileSync(process.execPath, [fileURLToPath(new URL("./migrate.mjs", import.meta.url))], { stdio: "inherit" });

const client = new pg.Client({ connectionString: databaseUrl() });
await client.connect();
try {
  // 2. No data left behind in the shared database.
  const { rows } = await client.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]);
  if (rows[0].n > 0) {
    console.error(
      `\n${name} already has ${rows[0].n} orders in the SHARED database. Moving a company's data to another ` +
        "database is a separate job, so I've changed nothing. Use a new company for the dedicated tier.",
    );
    process.exit(1);
  }
  // 3. The directory entry.
  await client.query(
    `INSERT INTO tenants (org_id, tier, database_binding, database_name) VALUES ($1, 'dedicated', $2, $3)
     ON CONFLICT (org_id) DO UPDATE SET tier = 'dedicated', database_binding = $2, database_name = $3`,
    [orgId, slot.binding, slot.database],
  );
  console.log(`\nDone. ${name} is on the DEDICATED tier: its data now lives in ${slot.database} (binding ${slot.binding}).`);
  console.log(`Next: npm run db:seed with the same email, to give it sample data in its own database.`);
} finally {
  await client.end();
}
