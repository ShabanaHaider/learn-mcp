// Direct database helpers for the tests, with the same two roles as production:
//   asOwner     the owner role (DATABASE_URL in .dev.vars). It can skip row-level security, so the
//               tests use it to set up and clean up test companies, and to run the role check.
//   asConnector stockroom_app, the Worker's own role (the HYPERDRIVE bindings), to prove what the
//               Worker can and can't do.
// Step 07: each takes the database to use, "shared" (the default) or "dedicated" (the
// enterprise company's own database, stockroom_dedicated_1).
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { EMBEDDERS, productText, replacePolicyDocument, splitPolicy, testEmbed, vectorLiteral } from "../src/retrieval-core.js";

export type Place = "shared" | "dedicated";

// The dedicated database's name, from db/tenant-databases.json.
export const DEDICATED_DATABASE = (JSON.parse(env.TEST_TENANT_DATABASES) as { dedicated: { database: string }[] }).dedicated[0].database;

function ownerUrl(place: Place): string {
  if (place === "shared") return env.DATABASE_URL;
  const url = new URL(env.DATABASE_URL);
  url.pathname = `/${DEDICATED_DATABASE}`;
  return url.toString();
}

async function open(connectionString: string): Promise<Client> {
  const db = new Client({ connectionString });
  db.on("error", () => undefined); // the socket closing after end() is expected
  await db.connect();
  return db;
}

async function using<T>(connectionString: string, fn: (db: Client) => Promise<T>): Promise<T> {
  const db = await open(connectionString);
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

export function asOwner<T>(fn: (db: Client) => Promise<T>, place: Place = "shared"): Promise<T> {
  return using(ownerUrl(place), fn);
}

export function asConnector<T>(fn: (db: Client) => Promise<T>, place: Place = "shared"): Promise<T> {
  return using(place === "shared" ? env.HYPERDRIVE.connectionString : env.HYPERDRIVE_DEDICATED_1.connectionString, fn);
}

// The company inside an access token (the same claim the server reads).
export function orgOf(token: string): string {
  const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, string>;
  return payload["https://stockroom.example/org_id"];
}

const SEED = env.TEST_SEED_SQL.split(/;\s*(?:\r?\n|$)/)
  .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
  .filter(Boolean);

// Copies the demo company's sample data into a test company, in the given database.
export function seedCompany(orgId: string, place: Place = "shared"): Promise<void> {
  return asOwner(async (db) => {
    for (const statement of SEED) await db.query(statement, [orgId]);
  }, place);
}

// Deletes a test company's rows again (children first, because of the foreign keys), its
// settings, and its tenant directory entry, in the given database.
export function deleteCompany(orgId: string, place: Place = "shared"): Promise<void> {
  return asOwner(async (db) => {
    for (const table of ["events_outbox", "event_subscribers", "sales_reports", "import_rows", "imports", "policy_documents", "order_items", "orders", "products", "customers", "categories", "company_settings", "company_playbooks", "stripe_events", "billing_checkout_sessions", "company_billing", "tenants"]) {
      await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    }
  }, place);
}

// Puts a company on the dedicated tier, as npm run tenant:dedicated does: one row in the
// SHARED database's tenant directory.
export function makeDedicated(orgId: string): Promise<void> {
  return asOwner(async (db) => {
    await db.query(
      `INSERT INTO tenants (org_id, tier, database_binding, database_name) VALUES ($1, 'dedicated', 'HYPERDRIVE_DEDICATED_1', $2)
       ON CONFLICT (org_id) DO UPDATE SET tier = 'dedicated', database_binding = 'HYPERDRIVE_DEDICATED_1', database_name = $2`,
      [orgId, DEDICATED_DATABASE],
    );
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

// ---------------------------------------------------------------------------
// Step 08: policies and product embeddings for test companies, made with the TEST embedder (the
// one the Worker uses in tests), loaded as the owner, the way npm run embed does.
// ---------------------------------------------------------------------------
export const POLICIES = JSON.parse(env.TEST_POLICIES) as Record<string, Record<string, string>>;
const TEST_MODEL = EMBEDDERS.test.model;

export function loadPolicies(orgId: string, folder: string, place: Place = "shared"): Promise<void> {
  return asOwner(async (db) => {
    await db.query("BEGIN");
    for (const [documentId, text] of Object.entries(POLICIES[folder])) {
      const { title, passages } = splitPolicy(text);
      const vectors = testEmbed(passages.map((p) => `${title}: ${p.content}`));
      await replacePolicyDocument(db, { orgId, documentId, title: title ?? documentId, updatedBy: "test", model: TEST_MODEL, passages, vectors });
    }
    await db.query("COMMIT");
  }, place);
}

export function embedProducts(orgId: string, place: Place = "shared"): Promise<void> {
  return asOwner(async (db) => {
    const { rows } = await db.query<{ product_id: number; name: string; description: string }>(
      "SELECT product_id, name, description FROM products WHERE org_id = $1 AND description IS NOT NULL",
      [orgId],
    );
    const vectors = testEmbed(rows.map((r) => productText(r.name, r.description)));
    for (const [i, r] of rows.entries()) {
      await db.query("UPDATE products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2", [
        orgId,
        r.product_id,
        vectorLiteral(vectors[i]),
        TEST_MODEL,
      ]);
    }
  }, place);
}
