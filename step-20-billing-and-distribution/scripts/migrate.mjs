// Applies the numbered SQL files in db/migrations/ to EVERY tenant database, in order, once each:
// first the shared database (the one in the connection string), then each dedicated database
// listed in db/tenant-databases.json. A dedicated database that doesn't exist yet is created
// first. Every database gets exactly the same migrations, so the tools work the same in all of
// them and never need to know which one they are using (book lesson 19.7).
//
//   npm run db:migrate                  uses DATABASE_URL from .dev.vars (your dev branch)
//   $env:DATABASE_URL="..."; npm run db:migrate   (PowerShell) uses another branch, just this once
//
// It records every file it has run in the table public.schema_migrations of each database, so
// running it again only applies new files. Each file runs inside a transaction: if any statement
// in it fails, none of that file's changes are kept, and the script stops.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { databaseUrl, describeUrl, tenantDatabases } from "./database-url.mjs";

const dir = fileURLToPath(new URL("../db/migrations/", import.meta.url));
// Only files named like 0001_something.sql, sorted by name, which is also by number.
const files = readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();

// CREATE DATABASE can't run inside a transaction, and its name can't be a $1 parameter. The
// names come from our own db/tenant-databases.json and are checked to be plain words first.
// It uses Neon's direct host (without "-pooler"), because creating a database is a job for a
// direct connection rather than the connection pooler.
async function ensureDatabase(sharedUrl, name) {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`"${name}" isn't a safe database name.`);
  const direct = new URL(sharedUrl);
  direct.hostname = direct.hostname.replace("-pooler.", ".");
  const client = new pg.Client({ connectionString: direct.toString() });
  await client.connect();
  try {
    const { rows } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (rows.length > 0) return false;
    await client.query(`CREATE DATABASE ${name}`);
    return true;
  } finally {
    await client.end();
  }
}

// Applies the missing migration files to one database. Returns false if a file failed.
async function migrate(url) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename   text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const done = new Set((await client.query("SELECT filename FROM public.schema_migrations")).rows.map((r) => r.filename));
    let applied = 0;
    for (const file of files) {
      if (done.has(file)) {
        console.log(`  skip   ${file} (already applied)`);
        continue;
      }
      const sql = readFileSync(dir + file, "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO public.schema_migrations (filename) VALUES ($1)", [file]);
        await client.query("COMMIT");
        console.log(`  apply  ${file}`);
        applied++;
      } catch (error) {
        await client.query("ROLLBACK");
        console.error(`  FAILED ${file}: ${error.message}`);
        console.error("Nothing from this file was kept. Fix it and run npm run db:migrate again.");
        return false;
      }
    }
    console.log(applied ? `  Done: ${applied} migration(s) applied.` : "  Done: this database is up to date.");
    return true;
  } finally {
    await client.end();
  }
}

const sharedUrl = databaseUrl();
for (const db of tenantDatabases(sharedUrl)) {
  console.log(`\n${db.label} database: ${describeUrl(db.url)}`);
  if (db.label !== "shared" && (await ensureDatabase(sharedUrl, db.database))) console.log(`  created database ${db.database}`);
  if (!(await migrate(db.url))) {
    process.exitCode = 1;
    break;
  }
}
