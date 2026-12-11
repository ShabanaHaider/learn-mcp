// Gives the connector role (stockroom_app, made by migration 0005) a new random password, lets
// it log in, and saves its connection string in .secrets/ so you never have to copy it by hand.
//
//   npm run db:app-role dev          your step-19-dev branch (DATABASE_URL in .dev.vars)
//   npm run db:app-role production   your step-19 branch: set $env:DATABASE_URL to the step-19
//                                    OWNER connection string first (see the setup guide)
//
// It connects as the OWNER role (the one in the connection string Neon gave you), because only
// the owner may change another role's password. The new string uses the branch's direct host
// (no "-pooler"), which is what Hyperdrive wants: Hyperdrive does the pooling itself.
//
// Running it again makes a NEW password, and the old one stops working at once. For production,
// that means you must also recreate Hyperdrive (npm run hyperdrive:update).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { databaseUrl, describeUrl, secretPath, TARGETS } from "./database-url.mjs";

const target = process.argv.slice(2).find((a) => TARGETS.includes(a));
if (!target) {
  console.error("Say which branch: npm run db:app-role dev, npm run db:app-role staging, or npm run db:app-role production");
  process.exit(1);
}
if (target !== "dev" && !process.env.DATABASE_URL) {
  console.error(
    `For ${target}, first put the ${target === "staging" ? "step-19-staging" : "step-19"} branch's OWNER connection string in this PowerShell window:\n` +
      '  $env:DATABASE_URL = "postgresql://neondb_owner:..."\n' +
      `then run npm run db:app-role ${target} again. (Without it I'd change your dev branch by mistake.)`,
  );
  process.exit(1);
}

const ownerUrl = databaseUrl();
console.log(`Database: ${describeUrl(ownerUrl)}`);

// 32 random letters, digits, "-" and "_": about 190 bits, far above Neon's 60-bit minimum, and
// no character that needs escaping in SQL or in a URL.
const password = randomBytes(24).toString("base64url");

const client = new pg.Client({ connectionString: ownerUrl });
await client.connect();
try {
  const { rows } = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app'");
  if (rows.length === 0) {
    console.error("The role stockroom_app doesn't exist on this branch yet. Run npm run db:migrate first.");
    process.exitCode = 1;
  } else {
    // ALTER ROLE can't take $1 parameters, so the password is put in the SQL text. That's safe
    // here because we made it ourselves from base64url characters only.
    await client.query(`ALTER ROLE stockroom_app WITH LOGIN PASSWORD '${password}'`);

    // The same address as the owner's, with the connector's name and password, the direct host,
    // and only sslmode=require (Neon's "&channel_binding=require" can break on Windows command lines).
    const url = new URL(ownerUrl);
    url.username = "stockroom_app";
    url.password = password;
    url.hostname = url.hostname.replace("-pooler.", ".");
    // Neon needs TLS; the throwaway Postgres that CI starts beside the job (step 17) has none, and asking for it would fail.
    const local = ["localhost", "127.0.0.1"].includes(url.hostname);
    url.search = local ? "" : "?sslmode=require";
    const file = secretPath(target);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, url.toString() + "\n");
    console.log(`Done. stockroom_app can log in, and its connection string is saved in .secrets/app-${target}.url`);
    console.log(`It points at: ${describeUrl(url.toString())}. The .secrets folder is ignored by Git; never paste it anywhere.`);
    if (target !== "dev") console.log(`Next: npm run hyperdrive:create${target === "staging" ? ":staging" : ""} (or hyperdrive:update if Hyperdrive already exists).`);
  }
} finally {
  await client.end();
}
