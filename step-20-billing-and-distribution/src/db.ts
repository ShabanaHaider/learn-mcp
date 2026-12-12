// The connection to Neon Postgres, Stockroom's business database, and the TENANT ROUTER: the one
// place that turns a company into the right database connection (book lesson 19.7).
//
// Step 07: there is more than one tenant database.
//   - Most companies live in the SHARED database, reached through the HYPERDRIVE binding, with
//     row-level security keeping their rows apart (step 06).
//   - An enterprise company can live in a DEDICATED database of its own, reached through its own
//     Hyperdrive binding (HYPERDRIVE_DEDICATED_1). The same migrations and the same row-level
//     security run there too, as a second lock.
// The tenant directory (the shared database's `tenants` table) says which one each company uses.
// The tools never know: they call forTenant(tenant, ...) and get a connection to the right place.
//
// Every connection logs in as stockroom_app, the connector role, which can't skip row-level
// security (db/migrations/0005). A fresh Client per request is cheap, because Hyperdrive keeps
// warm connections and lends one out; nothing is kept in memory between requests.
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { span } from "./telemetry";

// One row as the tools see it: Postgres numbers arrive as JS numbers (see the ::float8 and
// ::int casts in the SQL), dates as text, missing values as null.
export type Row = Record<string, string | number | null>;

// ---------------------------------------------------------------------------
// The databases this Worker may connect to. A FIXED list, so nothing (not a tool argument, not
// even a bad row in the directory) can send a company's queries anywhere else.
// Keep DEDICATED_DATABASES in step with db/tenant-databases.json (a test checks they match).
// ---------------------------------------------------------------------------
export const SHARED_DATABASE = "HYPERDRIVE";
export const DEDICATED_DATABASES = {
  HYPERDRIVE_DEDICATED_1: () => env.HYPERDRIVE_DEDICATED_1,
} as const;
export type DatabaseBinding = typeof SHARED_DATABASE | keyof typeof DEDICATED_DATABASES;

export function isDedicatedDatabase(name: string): name is keyof typeof DEDICATED_DATABASES {
  return Object.hasOwn(DEDICATED_DATABASES, name);
}

function connectionString(database: DatabaseBinding): string {
  return database === SHARED_DATABASE ? env.HYPERDRIVE.connectionString : DEDICATED_DATABASES[database]().connectionString;
}

// Opens a connection to one database, runs fn, and always closes the connection again, even if
// fn fails. Tools must NOT call this directly: they use forTenant below, which picks the database
// AND sets the company. A query run here has no company set, so row-level security shows it
// nothing (fails closed).
export async function withDb<T>(database: DatabaseBinding, fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: connectionString(database) });
  // Without a listener, an error on an idle connection (for example the socket closing as we
  // say goodbye) would crash the request. Errors during a query still reach the caller.
  db.on("error", (error) => console.warn("Postgres connection closed:", error.message));
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end().catch(() => undefined); // a failed goodbye must not hide fn's own result or error
  }
}

// Runs fn inside ONE transaction for ONE company, in that company's database (book lesson 19.9):
//   BEGIN [READ ONLY]
//   SELECT set_config('app.tenant_id', <company>, true)   -- "true" = for this transaction only
//   ...the tool's queries...
//   COMMIT                                                -- the setting disappears here
//
// Why "for this transaction only": Hyperdrive hands the same pooled database connection to the
// next request, which may be another company's. With "true", Postgres forgets the company at
// COMMIT or ROLLBACK, so a pooled connection never carries a company over.
//
// `tenant.database` was chosen by the tenant directory when the request started (tenant.ts);
// it never comes from a tool. The company travels as a parameter ($1), never pasted into the
// SQL. Read-only tools pass { write: false } (the default), so Postgres itself refuses any write
// they might attempt. If fn throws, everything it wrote is rolled back: all or nothing.
export async function forTenant<T>(
  tenant: { orgId: string; database: DatabaseBinding },
  fn: (db: Client) => Promise<T>,
  options: { write?: boolean } = {},
): Promise<T> {
  if (!tenant.orgId) throw new Error("forTenant needs a company"); // never run "as nobody" by mistake
  // Step 17: the whole transaction is one span, "db.transaction", so a trace shows how long the database
  // took (connecting, the queries, the commit) inside the tool call that asked for it. Its attributes are
  // the company, which database and whether it could write: never a query or a value.
  return span("db.transaction", { "org.id": tenant.orgId, "db.binding": tenant.database, "db.write": options.write === true }, () =>
    withDb(tenant.database, async (db) => {
      await db.query(options.write ? "BEGIN" : "BEGIN READ ONLY");
      try {
        await db.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.orgId]);
        const result = await fn(db);
        await db.query("COMMIT");
        return result;
      } catch (error) {
        await db.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    }),
  );
}

// Step 20: THE NARROW LOOKUP for Stripe's webhook. A webhook arrives with no signed-in person, so there is no
// company to set, and forced row-level security would show it nothing. The two billing policies (migration 0016)
// allow ONE extra way to see ONE row: by presenting the exact Stripe session or subscription ID. This helper sets
// that one setting, for this transaction only, and returns just the company (and, for a session, the plan) that
// the stored record names. It can never list rows, and it only reads the SHARED database, where billing lives.
export type BillingLookup = { orgId: string; planCode: string | null };

export async function forBillingLookup(kind: "session" | "subscription", stripeId: string): Promise<BillingLookup | null> {
  return withDb(SHARED_DATABASE, async (db) => {
    await db.query("BEGIN READ ONLY");
    try {
      const setting = kind === "session" ? "app.lookup_session_id" : "app.lookup_subscription_id";
      await db.query("SELECT set_config($1, $2, true)", [setting, stripeId]);
      const { rows } =
        kind === "session"
          ? await db.query<{ org_id: string; plan_code: string }>(
              "SELECT org_id, plan_code FROM billing_checkout_sessions WHERE session_id = $1",
              [stripeId],
            )
          : await db.query<{ org_id: string; plan_code: string }>(
              "SELECT org_id, plan_code FROM company_billing WHERE stripe_subscription_id = $1",
              [stripeId],
            );
      await db.query("COMMIT");
      return rows[0] ? { orgId: rows[0].org_id, planCode: kind === "session" ? rows[0].plan_code : null } : null;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}

// The tenant directory: where does this company live? Read from the SHARED database, as that
// company (row-level security lets it see only its own row). No row means the shared tier.
// A row that names a database we don't know is refused (fails closed), never "guessed".
export async function readTenantDirectory(orgId: string): Promise<DatabaseBinding> {
  const row = await forTenant({ orgId, database: SHARED_DATABASE }, async (db) => {
    const { rows } = await db.query<{ tier: string; database_binding: string | null }>(
      "SELECT tier, database_binding FROM tenants WHERE org_id = $1",
      [orgId],
    );
    return rows[0];
  });
  if (!row || row.tier === "shared") return SHARED_DATABASE;
  if (row.tier === "dedicated" && row.database_binding && isDedicatedDatabase(row.database_binding)) return row.database_binding;
  throw new Error("The tenant directory names a database this Worker doesn't know");
}

// Runs one fixed query with its parameters ($1, $2...) and returns its rows. The SQL text
// is always written in this project; values from a tool call only ever travel as parameters,
// so they can never change what the query does.
export async function query(db: Client, sql: string, params: unknown[] = []): Promise<Row[]> {
  const result = await db.query<Row>(sql, params);
  return result.rows;
}
