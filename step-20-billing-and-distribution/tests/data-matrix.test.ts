// The data matrix (book lesson 19.12): act as one company against every table and every tool,
// and find nothing of another company's. Two companies take part: Hassan Wholesale (the sample
// data) and Sara's Lahore Traders (empty). Sara must never see, change or learn about any of
// Hassan's rows, and Hassan must still see all of his own.
//
// Five groups of checks:
//   1. the role check: nothing can skip row-level security (db/checks/roles.sql)
//   2. the connector role, straight at the database: every table, with no company, as Sara,
//      as Hassan, plus writes that must be refused
//   3. one pooled connection shared by both companies, as Hyperdrive does
//   4. lock 1 on its own: every query of the server, run WITHOUT row-level security, still
//      returns nothing of Hassan's when asked for Sara
//   5. every tool, through the real server, as Sara
//
// The three planted bugs in NOTES.md are each caught by one of these groups.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "pg";
import { callTool, connectAs, type Connected } from "./oauth";
import { asConnector, asOwner, deleteCompany, errorCode, orgOf, seedCompany, tryAsCompany } from "./db";
import { BUSINESS_TABLES, COMPARISON_NAMES, COMPARISONS, describeSchema, QUESTION_NAMES, QUESTIONS } from "../src/sales";
import {
  FIND_CUSTOMER_SQL,
  FIND_PRODUCTS_SQL,
  LIST_ORDERS_SQL,
  LIST_ORDERS_TOTALS_SQL,
  NEXT_ORDER_NO_SQL,
  SOME_CUSTOMER_NAMES_SQL,
  SOME_PRODUCT_NAMES_SQL,
  SUMMARY_GROUPS,
  SUMMARY_SQL,
} from "../src/orders";

type Row = Record<string, unknown>;

let hassan: Connected;
let sara: Connected;
let hassanOrg: string;
let saraOrg: string;
// One of Hassan's customers, for the cross-company write attempts.
let hassanCustomerId: number;

beforeAll(async () => {
  hassan = await connectAs("Mr. Hassan", "hassan@hassan-wholesale.example");
  sara = await connectAs("Sara", "sara@lahore-traders.example");
  hassanOrg = orgOf(hassan.token);
  saraOrg = orgOf(sara.token);
  await seedCompany(hassanOrg);
  hassanCustomerId = await asOwner(async (db) => {
    const { rows } = await db.query("SELECT customer_id FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [hassanOrg]);
    return rows[0].customer_id as number;
  });
});
afterAll(async () => {
  await deleteCompany(hassanOrg);
  await deleteCompany(saraOrg);
});

// For each business table: how many rows the connection sees, and how many of them belong to a
// company other than `orgId`.
async function visible(db: Client, orgId: string | null): Promise<Record<string, { rows: number; foreign: number }>> {
  const seen: Record<string, { rows: number; foreign: number }> = {};
  for (const table of BUSINESS_TABLES) {
    const { rows } = await db.query(
      `SELECT count(*)::int AS rows, count(*) FILTER (WHERE org_id IS DISTINCT FROM $1)::int AS foreign FROM ${table}`,
      [orgId],
    );
    seen[table] = rows[0] as { rows: number; foreign: number };
  }
  return seen;
}

describe("1. the role check: nothing can skip row-level security", () => {
  it("passes every rule in db/checks/roles.sql", async () => {
    const results = await asOwner(async (db) => (await db.query(env.TEST_ROLE_CHECK_SQL)).rows as Row[]);
    const failed = results.filter((r) => !r.ok).map((r) => `${r.check_name} (${r.detail})`);
    expect(failed).toEqual([]);
    expect(results.length).toBeGreaterThanOrEqual(20);
  });

  it("the Worker's connection really is the connector role", async () => {
    const who = await asConnector(async (db) => (await db.query("SELECT current_user AS name")).rows[0] as Row);
    expect(who.name).toBe("stockroom_app");
  });
});

describe("2. the connector role, table by table", () => {
  it("with no company set, sees no rows in any table (fails closed)", async () => {
    const seen = await asConnector((db) => visible(db, null));
    for (const table of BUSINESS_TABLES) expect(seen[table], table).toEqual({ rows: 0, foreign: 0 });
  });

  it("as Sara, sees no rows at all (her company is empty)", async () => {
    const seen = await asConnector((db) => tryAsCompany(db, saraOrg, () => visible(db, saraOrg)));
    for (const table of BUSINESS_TABLES) expect(seen[table], table).toEqual({ rows: 0, foreign: 0 });
  });

  it("as Hassan, sees all of his own rows and nobody else's", async () => {
    const seen = await asConnector((db) => tryAsCompany(db, hassanOrg, () => visible(db, hassanOrg)));
    for (const table of BUSINESS_TABLES) {
      expect(seen[table].rows, table).toBeGreaterThan(0);
      expect(seen[table].foreign, table).toBe(0);
    }
    expect(seen.orders.rows).toBe(158);
  });

  it("as Sara, can't insert a row for Hassan's company in any table (WITH CHECK)", async () => {
    const attempts: Record<string, string> = {};
    await asConnector(async (db) => {
      const tryInsert = (table: string, sql: string, params: unknown[]) =>
        tryAsCompany(db, saraOrg, async () => {
          attempts[table] = await errorCode(() => db.query(sql, params));
        });
      await tryInsert("categories", "INSERT INTO categories (org_id, name) VALUES ($1, 'Planted')", [hassanOrg]);
      await tryInsert("customers", "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'X', 'x@x.example', 'X')", [hassanOrg]);
      await tryInsert(
        "products",
        "INSERT INTO products (org_id, name, category_id, list_price) SELECT $1, 'Planted', 1, 10",
        [hassanOrg],
      );
      await tryInsert(
        "orders",
        "INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-PLANTED', $2, current_date)",
        [hassanOrg, hassanCustomerId],
      );
      await tryInsert(
        "order_items",
        "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 1, 1, 1, 1)",
        [hassanOrg],
      );
    });
    // 42501: "new row violates row-level security policy". Anything else (even a foreign key
    // error) means the policy let the row through and only luck stopped it.
    expect(attempts).toEqual({
      categories: "42501",
      customers: "42501",
      products: "42501",
      orders: "42501",
      order_items: "42501",
    });
  });

  it("as Sara, can't change or delete Hassan's rows (USING hides them: zero rows touched)", async () => {
    const touched = await asConnector((db) =>
      tryAsCompany(db, saraOrg, async () => ({
        update: (await db.query("UPDATE customers SET city = 'Planted' WHERE org_id = $1", [hassanOrg])).rowCount,
        delete: (await db.query("DELETE FROM orders WHERE org_id = $1", [hassanOrg])).rowCount,
      })),
    );
    expect(touched).toEqual({ update: 0, delete: 0 });
  });

  it("can't write anything when no company is set", async () => {
    const code = await asConnector((db) =>
      tryAsCompany(db, null, () => errorCode(() => db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Nobody')", [saraOrg]))),
    );
    expect(code).toBe("42501");
  });

  it("can't point Sara's order at Hassan's customer (the company is part of every foreign key)", async () => {
    const code = await asConnector((db) =>
      tryAsCompany(db, saraOrg, () =>
        errorCode(() =>
          db.query("INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-X', $2, current_date)", [
            saraOrg,
            hassanCustomerId,
          ]),
        ),
      ),
    );
    expect(code).toBe("23503"); // foreign key violation: (Sara, that customer) doesn't exist
  });

  it("can't TRUNCATE, change the schema or read the migration log", async () => {
    const codes = await asConnector(async (db) => ({
      truncate: await errorCode(() => db.query("TRUNCATE orders")),
      create: await errorCode(() => db.query("CREATE TABLE planted (id int)")),
      migrations: await errorCode(() => db.query("SELECT * FROM schema_migrations")),
    }));
    expect(codes).toEqual({ truncate: "42501", create: "42501", migrations: "42501" });
  });
});

describe("3. one pooled connection, two companies taking turns", () => {
  it("never carries a company from one transaction to the next", async () => {
    await asConnector(async (db) => {
      for (let turn = 0; turn < 20; turn++) {
        const orgId = turn % 2 === 0 ? hassanOrg : saraOrg;
        await db.query("BEGIN READ ONLY");
        await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        const { rows } = await db.query(
          "SELECT count(*)::int AS orders, count(*) FILTER (WHERE org_id <> $1)::int AS foreign FROM orders",
          [orgId],
        );
        await db.query("COMMIT");
        expect(rows[0]).toEqual({ orders: orgId === hassanOrg ? 158 : 0, foreign: 0 });
        // Between transactions, as the next request would find the connection: no company, no rows.
        const between = await db.query("SELECT count(*)::int AS orders FROM orders");
        expect(between.rows[0].orders).toBe(0);
      }
    });
  });
});

describe("4. lock 1 on its own: every query filters by company even without row-level security", () => {
  // The owner role skips row-level security, so here ONLY each query's own org_id = $1 filter
  // stands between Sara and Hassan's rows. Asked for Sara's empty company, every query must
  // come back empty (or with zero totals).
  const isEmpty = (rows: Row[]) =>
    rows.every((r) => Object.values(r).every((v) => v === null || v === 0 || (Array.isArray(v) && v.length === 0)));

  // Without this, the owner would see nothing either and the group would prove nothing.
  it("the owner role really skips row-level security (Neon gives neondb_owner BYPASSRLS)", async () => {
    const [owner] = await asOwner(async (db) => (await db.query("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user")).rows);
    expect(owner.rolbypassrls).toBe(true);
  });

  it("every answer_business_question query", async () => {
    await asOwner(async (db) => {
      for (const name of QUESTION_NAMES) {
        const q = QUESTIONS[name];
        const { rows } = await db.query(q.sql, q.params({ orgId: saraOrg, startDate: null, endDate: null, limit: 25 }));
        expect(isEmpty(rows), `${name} returned another company's data: ${JSON.stringify(rows[0])}`).toBe(true);
      }
    });
  });

  it("every list_orders, get_sales_summary and create_order query", async () => {
    await asOwner(async (db) => {
      const filters = [saraOrg, null, null, null, null];
      const checks: [string, string, unknown[]][] = [
        ["list_orders page", LIST_ORDERS_SQL, [...filters, null, null, 50]],
        ["list_orders totals", LIST_ORDERS_TOTALS_SQL, filters],
        ...SUMMARY_GROUPS.map((g): [string, string, unknown[]] => [`summary by ${g}`, SUMMARY_SQL[g], [saraOrg, null, null, 36]]),
        ["find customer", FIND_CUSTOMER_SQL, [saraOrg, "orders@hassan-wholesale.example"]],
        ["find products", FIND_PRODUCTS_SQL, [saraOrg, ["basmati rice 5kg", "green tea 100g"]]],
        ["customer names", SOME_CUSTOMER_NAMES_SQL, [saraOrg]],
        ["product names", SOME_PRODUCT_NAMES_SQL, [saraOrg]],
      ];
      for (const [label, sql, params] of checks) {
        const { rows } = await db.query(sql, params);
        expect(isEmpty(rows), `${label} returned another company's data: ${JSON.stringify(rows[0])}`).toBe(true);
      }
      // The next order number must ignore other companies' numbers: Sara starts at SO-1001.
      const { rows } = await db.query(NEXT_ORDER_NO_SQL, [saraOrg]);
      expect(rows[0].order_no).toBe("SO-1001");
    });
  });

  it("describe_schema's counts and compare_designs' normalized side", async () => {
    await asOwner(async (db) => {
      const tables = await describeSchema(db, saraOrg);
      expect(tables.map((t) => t.yourRows)).toEqual([0, 0, 0, 0, 0]);
      for (const name of COMPARISON_NAMES) {
        const comparison = await COMPARISONS[name](db, saraOrg);
        expect(isEmpty(comparison.normalized), `compare_designs ${name}`).toBe(true);
      }
    });
  });
});

describe("5. every tool, as Sara, through the real server", () => {
  it("list_orders and get_sales_summary show nothing of Hassan's", async () => {
    const orders = await callTool(sara.token, "list_orders", { page_size: 50 });
    expect(orders.result!.structuredContent).toMatchObject({ orders: [], next_cursor: null, matching_orders: 0, matching_total_pkr: 0 });
    const byCustomer = await callTool(sara.token, "list_orders", { customer: "hassan" });
    expect(byCustomer.result!.structuredContent).toMatchObject({ matching_orders: 0 });
    for (const group_by of SUMMARY_GROUPS) {
      const summary = await callTool(sara.token, "get_sales_summary", { group_by });
      expect(summary.result!.structuredContent).toMatchObject({ groups: [], total: { orders: 0, revenue_pkr: 0 } });
    }
  });

  it("Hassan's customer gets exactly the same 'not found' as a customer that exists nowhere", async () => {
    const order = (customer: string) =>
      callTool(sara.token, "create_order", { customer, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    const hassans = await order("orders@hassan-wholesale.example");
    const nobodys = await order("nobody@nowhere.example");
    expect(hassans.result!.isError).toBe(true);
    const text = (reply: typeof hassans, customer: string) => reply.result!.content![0].text.replace(customer, "<customer>");
    expect(text(hassans, "orders@hassan-wholesale.example")).toBe(text(nobodys, "nobody@nowhere.example"));
  });

  it("while Hassan, through the same server, still sees all 158 of his orders", async () => {
    // If a tool ran its query outside forTenant (no company set), row-level security would
    // show it nothing and this would fail: the planted bug 3 in NOTES.md.
    const orders = await callTool(hassan.token, "list_orders", { page_size: 1 });
    expect(orders.result!.structuredContent).toMatchObject({ matching_orders: 158 });
    const summary = await callTool(hassan.token, "get_sales_summary", { group_by: "month" });
    expect(summary.result!.structuredContent).toMatchObject({ total: { orders: 158, revenue_pkr: 3300060 } });
  });
});
