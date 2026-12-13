// The connection to Neon Postgres, Stockroom Inventory's business database.
//
// Every connection logs in as stockroom_app, the connector role, which can't skip row-level security
// (db/migrations/0003). It goes through Hyperdrive (the HYPERDRIVE binding), which keeps warm
// connections, so a fresh Client per request is cheap; nothing is kept in memory between requests.
//
// The ONE way a tool reaches the data is forTenant(): it opens a transaction, sets the company for that
// transaction only, runs the tool's queries, and commits (book lesson 19.9). ARCHITECTURE.md rule R1:
// only this file opens a connection or sets app.tenant_id.
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { span } from "./telemetry";

// One row as the tools see it: numbers as JS numbers (see the ::float8 and ::int casts in the SQL),
// dates as text, missing values as null.
export type Row = Record<string, string | number | null>;

// Opens a connection, runs fn, and always closes the connection again, even if fn fails. Not exported:
// a query run without a company would see nothing (row-level security fails closed), so tools must use
// forTenant below.
async function withDb<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  // Without a listener, an error on an idle connection (the socket closing as we say goodbye) would
  // crash the request. Errors during a query still reach the caller.
  db.on("error", (error) => console.warn("Postgres connection closed:", error.message));
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end().catch(() => undefined); // a failed goodbye must not hide fn's own result or error
  }
}

// Runs fn inside ONE transaction for ONE company:
//   BEGIN [READ ONLY]
//   SELECT set_config('app.tenant_id', <company>, true)   -- "true" = for this transaction only
//   ...the tool's queries...
//   COMMIT                                                -- the setting disappears here
// Why "for this transaction only": Hyperdrive hands the same pooled connection to the next request,
// which may be another company's. With "true", Postgres forgets the company at COMMIT or ROLLBACK.
// The company travels as a parameter ($1), never pasted into the SQL. Read-only tools leave write off,
// so Postgres itself refuses any write they might attempt. If fn throws, everything is rolled back.
export async function forTenant<T>(tenant: { orgId: string }, fn: (db: Client) => Promise<T>, options: { write?: boolean } = {}): Promise<T> {
  if (!tenant.orgId) throw new Error("forTenant needs a company"); // never run "as nobody" by mistake
  // The whole transaction is one trace span, "db.transaction": the company and whether it could write,
  // never a query or a value.
  return span("db.transaction", { "org.id": tenant.orgId, "db.write": options.write === true }, () =>
    withDb(async (db) => {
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

// Runs one fixed query with its parameters ($1, $2...) and returns its rows. The SQL text is always
// written in this project; values from a tool call only ever travel as parameters.
export async function query(db: Client, sql: string, params: unknown[] = []): Promise<Row[]> {
  const result = await db.query<Row>(sql, params);
  return result.rows;
}
