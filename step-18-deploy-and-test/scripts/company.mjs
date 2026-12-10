// Shared helpers for the scripts that act on one company (npm run db:seed, npm run tenant:dedicated).
import { execSync } from "node:child_process";
import pg from "pg";
import { DEDICATED, withDatabase } from "./database-url.mjs";

// Which company the command is for, from its arguments:
//   you@example.com            the company that person belongs to, looked up in the deployed D1
//   you@example.com local      the same, in the local D1 (npm run dev)
//   --org <companyId>          a company ID you already know
// If the person belongs to several companies, it uses the one they joined first and says so.
export function findCompany(args, usage) {
  // "local" works without the dashes too, because PowerShell can swallow "--" before npm sees it.
  const local = args.includes("--local") || args.includes("local");
  const orgFlag = args.indexOf("--org");
  if (orgFlag >= 0 && args[orgFlag + 1]) return { orgId: args[orgFlag + 1], name: args[orgFlag + 1] };
  const email = args.find((a) => a.includes("@"));
  if (!email) {
    console.error(usage);
    process.exit(1);
  }
  // Checked before it goes into the SQL below, so the email can't change the query.
  if (!/^[^\s'";]+@[^\s'";]+$/.test(email)) {
    console.error(`"${email}" doesn't look like an email address.`);
    process.exit(1);
  }
  // Ask D1 (Better Auth's tables) which companies this person belongs to.
  const sql =
    "SELECT o.id AS id, o.name AS name FROM user u " +
    "JOIN member m ON m.userId = u.id JOIN organization o ON o.id = m.organizationId " +
    `WHERE lower(u.email) = lower('${email}') ORDER BY m.createdAt`;
  // One command line, with the SQL inside double quotes, so both Windows (cmd.exe) and macOS
  // or Linux pass it to Wrangler as a single value. The SQL itself only uses single quotes.
  const command = `npx wrangler d1 execute AUTH_DB ${local ? "--local" : "--remote"} --json --command "${sql}"`;
  const rows = JSON.parse(execSync(command, { encoding: "utf8" }))[0]?.results ?? [];
  if (rows.length === 0) {
    console.error(`No company found for ${email}. Connect the server in Claude or ChatGPT and sign up first.`);
    process.exit(1);
  }
  if (rows.length > 1) {
    console.log(`${email} belongs to ${rows.length} companies: ${rows.map((r) => `${r.name} (${r.id})`).join(", ")}.`);
    console.log("Using the first one. To pick another, run the command again with --org <companyId>.");
  }
  console.log(`Company: ${rows[0].name} (${rows[0].id})`);
  return { orgId: rows[0].id, name: rows[0].name };
}

// Where a company's data lives, read from the tenant directory in the SHARED database (the same
// question the Worker's tenant router asks). Returns the owner's connection string for it.
export async function companyDatabase(sharedUrl, orgId) {
  const client = new pg.Client({ connectionString: sharedUrl });
  await client.connect();
  try {
    const { rows } = await client.query("SELECT tier, database_name FROM tenants WHERE org_id = $1", [orgId]);
    if (rows.length === 0 || rows[0].tier === "shared") return { label: "shared", url: sharedUrl };
    const known = DEDICATED.find((d) => d.database === rows[0].database_name);
    if (!known) throw new Error(`The directory names database "${rows[0].database_name}", which isn't in db/tenant-databases.json.`);
    return { label: `dedicated (${known.database})`, url: withDatabase(sharedUrl, known.database) };
  } finally {
    await client.end();
  }
}
