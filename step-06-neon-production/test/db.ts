// Direct database helpers for the tests, with the same two roles as production:
//   asOwner     the owner role (DATABASE_URL in .dev.vars). It can skip row-level security, so the
//               tests use it to set up and clean up test companies, and to run the role check.
//   asConnector stockroom_app, the Worker's own role (the HYPERDRIVE binding), to prove what the
//               Worker can and can't do.
import { env } from "cloudflare:workers";
import { Client } from "pg";

async function open(connectionString: string): Promise<Client> {
  const db = new Client({ connectionString });
  db.on("error", () => undefined); // the socket closing after end() is expected
  await db.connect();
  return db;
}

export async function asOwner<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = await open(env.DATABASE_URL);
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

export async function asConnector<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = await open(env.HYPERDRIVE.connectionString);
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

// The company inside an access token (the same claim the server reads).
export function orgOf(token: string): string {
  const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, string>;
  return payload["https://stockroom.example/org_id"];
}

const SEED = env.TEST_SEED_SQL.split(/;\s*(?:\r?\n|$)/)
  .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
  .filter(Boolean);

// Copies the demo company's sample data into a test company.
export function seedCompany(orgId: string): Promise<void> {
  return asOwner(async (db) => {
    for (const statement of SEED) await db.query(statement, [orgId]);
  });
}

// Deletes a test company's rows again (children first, because of the foreign keys).
export function deleteCompany(orgId: string): Promise<void> {
  return asOwner(async (db) => {
    for (const table of ["order_items", "orders", "products", "customers", "categories"]) {
      await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    }
  });
}

// Runs fn as the connector inside one company's transaction, then ROLLS BACK, so a test that
// tries a forbidden write never leaves anything behind even if the write wrongly succeeds.
export async function tryAsCompany<T>(db: Client, orgId: string | null, fn: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    if (orgId) await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    return await fn();
  } finally {
    await db.query("ROLLBACK");
  }
}

// The Postgres error code of a failed query (42501 = not allowed, 23503 = foreign key), or "ok".
export async function errorCode(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (error) {
    return String((error as { code?: string }).code ?? "unknown");
  }
}
