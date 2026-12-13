// Applies the numbered SQL files in db/migrations/ to the database, in order, once each.
//
//   npm run db:migrate                                 uses DATABASE_URL from .dev.vars (your step-21-dev branch)
//   $env:DATABASE_URL="..."; npm run db:migrate        (PowerShell) uses another branch, just for that window
//
// It prints the host first, so you can check it is the branch you meant before anything runs. It records every
// file it has run in public.schema_migrations, so running it again only applies new files. Each file runs inside a
// transaction: if any statement fails, none of that file's changes are kept, and the script stops.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { databaseUrl, describeUrl } from "./database-url.mjs";

const dir = fileURLToPath(new URL("../db/migrations/", import.meta.url));
const files = readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();

const url = databaseUrl();
console.log(`Database: ${describeUrl(url)}`);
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
    try {
      await client.query("BEGIN");
      await client.query(readFileSync(dir + file, "utf8"));
      await client.query("INSERT INTO public.schema_migrations (filename) VALUES ($1)", [file]);
      await client.query("COMMIT");
      console.log(`  apply  ${file}`);
      applied++;
    } catch (error) {
      await client.query("ROLLBACK");
      console.error(`  FAILED ${file}: ${error.message}`);
      console.error("Nothing from this file was kept. Fix it and run npm run db:migrate again.");
      process.exitCode = 1;
      break;
    }
  }
  if (!process.exitCode) console.log(applied ? `Done: ${applied} migration(s) applied.` : "Done: this database is up to date.");
} finally {
  await client.end();
}
