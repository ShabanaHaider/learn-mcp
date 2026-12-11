// Finds the Neon connection string for the npm db:* scripts, without ever printing it.
// Order: the DATABASE_URL environment variable if it is set (handy for pointing at a fresh
// branch for one command), otherwise DATABASE_URL in this step's .dev.vars file.
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function databaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const devVars = fileURLToPath(new URL("../.dev.vars", import.meta.url));
  if (existsSync(devVars)) {
    for (const line of readFileSync(devVars, "utf8").split(/\r?\n/)) {
      const match = line.match(/^\s*DATABASE_URL\s*=\s*(.+?)\s*$/);
      if (match) return match[1].replace(/^["']|["']$/g, "");
    }
  }
  console.error("No DATABASE_URL found. Add your Neon connection string to .dev.vars (see .dev.vars.example).");
  process.exit(1);
}

// Which database we are about to change, with the password hidden, so you can check it is
// the branch you meant before anything runs.
export function describeUrl(url) {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname} (as ${u.username})`;
  } catch {
    return "(a connection string that could not be read)";
  }
}

// Splits a .sql file into single statements, for queries that take parameters ($1):
// Postgres runs only one statement at a time when parameters are used. Our seed file has
// no semicolons inside strings, so splitting on ";" at a line end is enough.
export function splitStatements(sql) {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((part) => part.replace(/^\s*--.*$/gm, "").trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// From step 06: the connector role's connection strings, kept in .secrets/ (ignored by Git).
//   .secrets/app-dev.url         stockroom_app on your step-19-dev branch (npm run dev, npm test)
//   .secrets/app-staging.url     stockroom_app on your step-19-staging branch (Hyperdrive, the staging server)
//   .secrets/app-production.url  stockroom_app on your step-19 branch (Hyperdrive, the live server)
// ---------------------------------------------------------------------------
export const TARGETS = ["dev", "staging", "production"];

export function secretPath(target) {
  return fileURLToPath(new URL(`../.secrets/app-${target}.url`, import.meta.url));
}

// Reads one of those files, or stops with a message saying which command creates it.
export function appUrl(target) {
  const path = secretPath(target);
  if (!existsSync(path)) {
    console.error(`.secrets/app-${target}.url doesn't exist yet. Create it with: npm run db:app-role ${target}`);
    process.exit(1);
  }
  return readFileSync(path, "utf8").trim();
}

// ---------------------------------------------------------------------------
// Step 07: tenant databases. The SHARED database is the one in the connection string (neondb).
// Every DEDICATED database is listed in db/tenant-databases.json and lives on the same Neon
// branch, so its address is the same with only the database name swapped. The same owner and
// the same stockroom_app role (and password) work for all of them, because Neon roles belong
// to the branch, not to one database.
// ---------------------------------------------------------------------------
const tenantDatabasesFile = fileURLToPath(new URL("../db/tenant-databases.json", import.meta.url));
export const DEDICATED = JSON.parse(readFileSync(tenantDatabasesFile, "utf8")).dedicated;

// The same connection string, pointed at another database on the same branch.
export function withDatabase(url, database) {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

// Every tenant database, shared first: [{ label, database, url }].
export function tenantDatabases(sharedUrl) {
  return [
    { label: "shared", database: new URL(sharedUrl).pathname.slice(1), url: sharedUrl },
    ...DEDICATED.map((d) => ({ label: `dedicated (${d.binding})`, database: d.database, url: withDatabase(sharedUrl, d.database) })),
  ];
}

// ---------------------------------------------------------------------------
// Step 08: any other setting from the environment or .dev.vars (such as the Workers AI account
// ID and token for npm run embed). Returns undefined if it is in neither.
// ---------------------------------------------------------------------------
export function devVar(name) {
  if (process.env[name]) return process.env[name];
  const devVars = fileURLToPath(new URL("../.dev.vars", import.meta.url));
  if (!existsSync(devVars)) return undefined;
  for (const line of readFileSync(devVars, "utf8").split(/\r?\n/)) {
    const match = line.match(new RegExp(`^\\s*${name}\\s*=\\s*(.+?)\\s*$`));
    if (match) return match[1].replace(/^["']|["']$/g, "");
  }
  return undefined;
}
