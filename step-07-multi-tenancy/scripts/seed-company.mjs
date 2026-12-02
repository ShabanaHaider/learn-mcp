// Copies the demo company's sample sales data into YOUR company, so that when you sign in
// from Claude or ChatGPT the tools have data to answer from.
//
//   npm run db:seed you@example.com            finds your company in the deployed D1
//   npm run db:seed you@example.com local      finds it in the local D1 (npm run dev)
//   npm run db:seed -- --org <companyId>       if you already know the company ID
//
// Step 07: the data goes into the database where the company LIVES: the shared database, or
// its dedicated database if the tenant directory says so (npm run tenant:dedicated). So move a
// company to the dedicated tier BEFORE seeding it.
// Safe to run twice: rows that already exist are skipped.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { databaseUrl, describeUrl, splitStatements } from "./database-url.mjs";
import { companyDatabase, findCompany } from "./company.mjs";

const { orgId } = findCompany(
  process.argv.slice(2),
  "Tell me whose company to fill: npm run db:seed you@example.com   (add the word local for the local server)",
);

const statements = splitStatements(
  readFileSync(fileURLToPath(new URL("../db/seed/copy-demo-company.sql", import.meta.url)), "utf8"),
);

const target = await companyDatabase(databaseUrl(), orgId);
console.log(`Database: ${target.label}, ${describeUrl(target.url)}`);
const client = new pg.Client({ connectionString: target.url });
await client.connect();
try {
  await client.query("BEGIN");
  for (const statement of statements) await client.query(statement, [orgId]);
  await client.query("COMMIT");
  const { rows } = await client.query(
    `SELECT (SELECT count(*) FROM customers WHERE org_id = $1)::int AS customers,
            (SELECT count(*) FROM products  WHERE org_id = $1)::int AS products,
            (SELECT count(*) FROM orders    WHERE org_id = $1)::int AS orders`,
    [orgId],
  );
  console.log(`Done. Your company now has ${rows[0].customers} customers, ${rows[0].products} products and ${rows[0].orders} orders.`);
} catch (error) {
  await client.query("ROLLBACK");
  console.error(`Seeding failed, nothing was changed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
