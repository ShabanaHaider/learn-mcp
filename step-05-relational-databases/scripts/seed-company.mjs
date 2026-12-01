// Copies the demo company's sample sales data into YOUR company, so that when you sign in
// from Claude or ChatGPT the tools have data to answer from.
//
//   npm run db:seed you@example.com            finds your company in the deployed D1
//   npm run db:seed you@example.com local      finds it in the local D1 (npm run dev)
//   npm run db:seed -- --org <companyId>          if you already know the company ID
//
// The data goes into the database in DATABASE_URL (.dev.vars, or the environment variable).
// Safe to run twice: rows that already exist are skipped.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { databaseUrl, describeUrl, splitStatements } from "./database-url.mjs";

const args = process.argv.slice(2);
// "local" works without the dashes too, because PowerShell can swallow "--" before npm sees it.
const local = args.includes("--local") || args.includes("local");
const orgFlag = args.indexOf("--org");
let orgId = orgFlag >= 0 ? args[orgFlag + 1] : undefined;
const email = args.find((a) => a.includes("@"));

if (!orgId && !email) {
  console.error("Tell me whose company to fill: npm run db:seed you@example.com   (add the word local for the local server)");
  process.exit(1);
}

if (!orgId) {
  // Checked before it goes into the SQL below, so the email can't change the query.
  if (!/^[^\s'";]+@[^\s'";]+$/.test(email)) {
    console.error(`"${email}" doesn't look like an email address.`);
    process.exit(1);
  }
  // Ask D1 (Better Auth's tables) which company this person belongs to.
  const sql =
    "SELECT o.id AS id, o.name AS name FROM user u " +
    "JOIN member m ON m.userId = u.id JOIN organization o ON o.id = m.organizationId " +
    `WHERE lower(u.email) = lower('${email}') ORDER BY m.createdAt LIMIT 1`;
  // One command line, with the SQL inside double quotes, so both Windows (cmd.exe) and macOS
  // or Linux pass it to Wrangler as a single value. The SQL itself only uses single quotes.
  const command = `npx wrangler d1 execute AUTH_DB ${local ? "--local" : "--remote"} --json --command "${sql}"`;
  const output = execSync(command, { encoding: "utf8" });
  const rows = JSON.parse(output)[0]?.results ?? [];
  if (rows.length === 0) {
    console.error(`No company found for ${email}. Connect the server in Claude or ChatGPT and sign up first.`);
    process.exit(1);
  }
  orgId = rows[0].id;
  console.log(`Company: ${rows[0].name} (${orgId})`);
}

const statements = splitStatements(
  readFileSync(fileURLToPath(new URL("../db/seed/copy-demo-company.sql", import.meta.url)), "utf8"),
);

const url = databaseUrl();
console.log(`Database: ${describeUrl(url)}`);
const client = new pg.Client({ connectionString: url });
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
