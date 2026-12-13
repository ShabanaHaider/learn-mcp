// npm run db:seed you@example.com   fills that person's company with Stockroom Inventory's sample data
// (4 suppliers, 12 products, four weeks of stock movements, purchase orders in every status), as the owner role.
// npm run db:seed you@example.com brita   loads the CLIENT's data instead (CLIENT.md: a UK Amazon seller of
// Brita pitchers, bottles and filters, costs in GBP; db/seed/brita-company.sql).
// Add the word local to look the person up in the local sign-in database (npm run dev) instead of the deployed one.
// It prints the database host first: check it is the branch you meant.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { databaseUrl, describeUrl, splitStatements } from "./database-url.mjs";
import { findCompany } from "./company.mjs";

const { orgId } = findCompany(process.argv.slice(2), "Tell me whose company to fill: npm run db:seed you@example.com   (add the word local for the local server)");
const seedFile = process.argv.slice(2).includes("brita") ? "brita-company.sql" : "sample-company.sql";
console.log(`Seed: db/seed/${seedFile}`);
const statements = splitStatements(readFileSync(fileURLToPath(new URL(`../db/seed/${seedFile}`, import.meta.url)), "utf8"));

const url = databaseUrl();
console.log(`Database: ${describeUrl(url)}`);
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query("BEGIN");
  for (const statement of statements) await client.query(statement, [orgId]);
  await client.query("COMMIT");
  const { rows } = await client.query(
    `SELECT (SELECT count(*) FROM suppliers WHERE org_id = $1)::int AS suppliers,
            (SELECT count(*) FROM products WHERE org_id = $1)::int AS products,
            (SELECT count(*) FROM purchase_orders WHERE org_id = $1)::int AS orders`,
    [orgId],
  );
  console.log(`Done. Your company now has ${rows[0].suppliers} suppliers, ${rows[0].products} products and ${rows[0].orders} purchase orders.`);
} catch (error) {
  await client.query("ROLLBACK");
  console.error(`Seeding failed, nothing was changed: ${error.message}`);
  if (error.code === "23505") console.error("(This company already has the sample data: it can only be loaded once.)");
  process.exitCode = 1;
} finally {
  await client.end();
}
