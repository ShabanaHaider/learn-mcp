// The connection to Neon Postgres, Stockroom's business database.
//
// Why the "pg" driver (node-postgres): it is the most widely used Postgres driver, it runs on
// Cloudflare Workers (over the runtime's TCP sockets, with Node.js compatibility, which is on
// by default), and it works the same against Neon, a local Postgres and, from step 06,
// Hyperdrive. The migration and seed scripts use it too, so there is one driver to learn.
//
// Why a new connection for every request: a Worker must not keep anything in memory between
// requests (Cloudflare may answer the next request from another copy). Opening a connection
// costs a few round trips to Neon; step 06 puts Hyperdrive in front to pool connections.
import { env } from "cloudflare:workers";
import { Client } from "pg";

// One row as the tools see it: Postgres numbers arrive as JS numbers (see the ::float8 and
// ::int casts in the SQL), dates as text, missing values as null.
export type Row = Record<string, string | number | null>;

// Opens a connection, runs fn, and always closes the connection again, even if fn fails.
export async function withDb<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: env.DATABASE_URL });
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

// Runs one fixed query with its parameters ($1, $2...) and returns its rows. The SQL text
// is always written in this project; values from a tool call only ever travel as parameters,
// so they can never change what the query does.
export async function query(db: Client, sql: string, params: unknown[] = []): Promise<Row[]> {
  const result = await db.query<Row>(sql, params);
  return result.rows;
}
