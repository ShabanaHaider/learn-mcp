// Step 20: npm run plans:free-limit <units>. Changes the FREE plan's monthly allowance in the database that DATABASE_URL
// points at, so you can reach the limit quickly when you test (for example 10 instead of 100), and put it back afterwards:
//
//   $env:DATABASE_URL="<the step-20 owner string>"; npm run plans:free-limit 10
//   $env:DATABASE_URL="<the step-20 owner string>"; npm run plans:free-limit 100
//
// The server remembers a plan for 60 seconds, so wait a minute after changing it. Only the free plan can be changed here.
import pg from "pg";
import { databaseUrl, describeUrl } from "./database-url.mjs";

const units = Number(process.argv[2]);
if (!Number.isInteger(units) || units < 1 || units > 100000) {
  console.error("Usage: npm run plans:free-limit <a whole number from 1 to 100000>");
  process.exit(1);
}
const url = databaseUrl();
console.log(`Database: ${describeUrl(url)}`);
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const result = await client.query("UPDATE plans SET monthly_units = $1 WHERE code = 'free'", [units]);
  console.log(`The free plan now allows ${units} units a month (${result.rowCount} row changed).`);
} finally {
  await client.end();
}
