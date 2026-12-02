// The connection to Neon Postgres, Stockroom's business database, and the one place where the
// company is set for the database's row-level security.
//
// Step 06: the Worker no longer holds a Neon password. It connects through Cloudflare
// Hyperdrive (the HYPERDRIVE binding in wrangler.jsonc), which keeps a pool of warm connections
// to Neon close to the database. Opening a "connection" to Hyperdrive is fast because Hyperdrive
// reuses one it already has, so a fresh Client per request (no memory kept between requests) is
// now cheap. Hyperdrive logs in as stockroom_app, the connector role, which can't skip the
// row-level security policies (db/migrations/0005).
import { env } from "cloudflare:workers";
import { Client } from "pg";

// One row as the tools see it: Postgres numbers arrive as JS numbers (see the ::float8 and
// ::int casts in the SQL), dates as text, missing values as null.
export type Row = Record<string, string | number | null>;

// Opens a connection, runs fn, and always closes the connection again, even if fn fails.
// Tools must NOT call this directly: they use forTenant below, which sets the company.
// A query run here has no company set, so row-level security shows it nothing (fails closed).
export async function withDb<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: env.HYPERDRIVE.connectionString });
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

// The company a piece of work runs for. Only ever built from the verified token (identity.ts),
// never from a tool argument.
export interface TenantContext {
  orgId: string;
}

// Runs fn inside ONE transaction that belongs to ONE company (book lesson 19.9):
//   BEGIN [READ ONLY]
//   SELECT set_config('app.tenant_id', <company>, true)   -- "true" = for this transaction only
//   ...the tool's queries...
//   COMMIT                                                -- the setting disappears here
//
// Why "for this transaction only": Hyperdrive hands the same pooled database connection to the
// next request, which may be another company's. A setting made with "false" would stay on that
// connection and the next caller would run as the previous company. With "true", Postgres
// forgets it at COMMIT or ROLLBACK, so a pooled connection never carries a company over.
//
// The company travels as a parameter ($1), never pasted into the SQL. Read-only tools pass
// { write: false } (the default), so Postgres itself refuses any write they might attempt.
// If fn throws, everything it wrote is rolled back: all or nothing.
export async function forTenant<T>(
  ctx: TenantContext,
  fn: (db: Client) => Promise<T>,
  options: { write?: boolean } = {},
): Promise<T> {
  if (!ctx.orgId) throw new Error("forTenant needs a company"); // never run "as nobody" by mistake
  return withDb(async (db) => {
    await db.query(options.write ? "BEGIN" : "BEGIN READ ONLY");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
      const result = await fn(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}

// Runs one fixed query with its parameters ($1, $2...) and returns its rows. The SQL text
// is always written in this project; values from a tool call only ever travel as parameters,
// so they can never change what the query does.
export async function query(db: Client, sql: string, params: unknown[] = []): Promise<Row[]> {
  const result = await db.query<Row>(sql, params);
  return result.rows;
}
