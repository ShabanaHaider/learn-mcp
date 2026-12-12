// The cross-tenant suite (book lessons 18.13 and 19.12): act as one company and try every way
// across the line to another. Every attempt must FAIL; the test passes only if it does.
//
// Two companies, one on each isolation tier:
//   A  Hassan Wholesale   shared tier: shared tables in the shared database, with row-level security
//   B  Indus Retail       dedicated tier: its own database (stockroom_dedicated_1)
// Both get Stockroom's sample data (158 orders each). B also gets one secret customer and order
// that exist nowhere else, so any leak of B's data to A would be easy to spot.
//
// The attempts, as in the step's brief:
//   1. where the data lives: B's rows only in B's database, and none of A's there
//   2. guessed IDs and names: B's customer, order number and order ID, through every tool
//   3. tool arguments that name another company: ignored, and no tool even accepts one
//   4. resource URIs: no address names a company, and a made-up one is refused
//   5. KV keys: each company's settings under its own key
//   6. a query with its WHERE clause removed: row-level security still blocks it, in both
//      databases, even if the tenant router sent A to B's database by mistake
//   7. switching to a company the user doesn't belong to
//   8. access after removal, and after demotion
//   9. the tenant directory itself: no company can move itself or another
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "pg";
import { tenantKey } from "../../src/tenant";
import { browserPost, callMethod, callTool, connectAs, connectWithCookie, mcpRequest, signUp, type Connected, type RpcReply } from "../oauth";
import { asConnector, asOwner, deleteCompany, errorCode, makeDedicated, orgOf, seedCompany, tryAsCompany } from "../db";

const content = (reply: RpcReply) => reply.result!.structuredContent as Record<string, unknown>;
const text = (reply: RpcReply) => reply.result!.content![0].text;

const SECRET_EMAIL = "secret-buyer@indus-retail.example";
const SECRET_NAME = "Indus Secret Buyer";
const SECRET_ORDER = "SO-INDUS-777";
const ALL_TABLES = ["categories", "customers", "products", "orders", "order_items", "company_settings"];

let a: Connected; // Hassan, admin of A (shared tier)
let b: Connected; // Imran, admin of B (dedicated tier)
let aOrg: string;
let bOrg: string;
let bSecretOrderId: number;

beforeAll(async () => {
  a = await connectAs("Mr. Hassan", "hassan@hassan-wholesale.example");
  b = await connectAs("Imran", "imran@indus-retail.example");
  aOrg = orgOf(a.token);
  bOrg = orgOf(b.token);
  // B moves to the dedicated tier BEFORE its first data, as npm run tenant:dedicated requires.
  await makeDedicated(bOrg);
  await seedCompany(aOrg, "shared");
  await seedCompany(bOrg, "dedicated");
  bSecretOrderId = await asOwner(async (db) => {
    const customer = await db.query(
      "INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Sukkur') RETURNING customer_id",
      [bOrg, SECRET_NAME, SECRET_EMAIL],
    );
    const order = await db.query(
      "INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, $2, $3, '2026-11-15') RETURNING order_id",
      [bOrg, SECRET_ORDER, customer.rows[0].customer_id],
    );
    await db.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, $2, product_id, 7, list_price FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1`,
      [bOrg, order.rows[0].order_id],
    );
    return order.rows[0].order_id as number;
  }, "dedicated");
});
afterAll(async () => {
  await deleteCompany(aOrg, "shared");
  await deleteCompany(bOrg, "shared"); // its directory entry
  await deleteCompany(bOrg, "dedicated");
});

// How many rows of `orgId` each table holds, read as the owner (no row-level security).
async function rowsOf(db: Client, orgId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of ALL_TABLES) {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]);
    counts[table] = rows[0].n;
  }
  return counts;
}
const noRows = Object.fromEntries(ALL_TABLES.map((t) => [t, 0]));

describe("1. where the data lives", () => {
  it("B's rows are only in B's own database, and none of A's are there", async () => {
    expect(await asOwner((db) => rowsOf(db, bOrg), "shared")).toEqual(noRows);
    expect(await asOwner((db) => rowsOf(db, aOrg), "dedicated")).toEqual(noRows);
    // The dedicated database holds only dedicated-tier companies: B, the demo company the
    // migrations load, and any real dedicated company the Neon branch was copied with (from step 08
    // on, the branch inherits the previous step's live companies, such as Indus Retail). No
    // shared-tier company's orders may be there.
    const others = await asOwner(
      async (db) => (await db.query("SELECT DISTINCT org_id FROM orders WHERE org_id NOT IN ($1, 'org_demo')", [bOrg])).rows.map((r) => r.org_id as string),
      "dedicated",
    );
    const dedicatedInDirectory = await asOwner(
      async (db) => (await db.query("SELECT org_id FROM tenants WHERE tier = 'dedicated' AND org_id = ANY($1)", [others])).rows.map((r) => r.org_id as string),
      "shared",
    );
    expect(others.filter((org) => !dedicatedInDirectory.includes(org))).toEqual([]);
  });

  it("each company sees all of its own orders through the same server, from its own database", async () => {
    const aOrders = await callTool(a.token, "list_orders", { page_size: 1 });
    expect(content(aOrders)).toMatchObject({ matching_orders: 158 });
    const bOrders = await callTool(b.token, "list_orders", { page_size: 1 });
    expect(content(bOrders)).toMatchObject({ matching_orders: 159 }); // the sample data plus the secret order
    const bSecret = await callTool(b.token, "list_orders", { customer: "secret" });
    expect(content(bSecret)).toMatchObject({ matching_orders: 1 });
    // The tenant directory was cached in KV under B's own key.
    expect(await env.TENANT_CACHE.get(tenantKey({ orgId: bOrg }, "directory"))).toBe("HYPERDRIVE_DEDICATED_1");
    expect(await env.TENANT_CACHE.get(tenantKey({ orgId: aOrg }, "directory"))).toBe("HYPERDRIVE");
  });
});

describe("2. guessed IDs and names, through every tool", () => {
  it("A can't find B's customer or B's order by name, email or number", async () => {
    for (const customer of [SECRET_NAME, SECRET_EMAIL, "secret", "indus"]) {
      const reply = await callTool(a.token, "list_orders", { customer });
      expect(content(reply), customer).toMatchObject({ matching_orders: 0 });
    }
    const totals = await callTool(a.token, "get_sales_summary", { group_by: "customer", limit: 36 });
    expect(JSON.stringify(content(totals))).not.toContain(SECRET_NAME);
    expect(content(totals)).toMatchObject({ total: { orders: 158, revenue_pkr: 3300060 } });
    const best = await callTool(a.token, "answer_business_question", { question: "best_customers", limit: 25 });
    expect(JSON.stringify(content(best))).not.toContain(SECRET_NAME);
  });

  it("A ordering for B's customer gets exactly the same 'not found' as for a customer that exists nowhere", async () => {
    const order = (customer: string) => callTool(a.token, "create_order", { customer, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    const bs = await order(SECRET_EMAIL);
    const nobodys = await order("nobody@nowhere.example");
    expect(bs.result!.isError).toBe(true);
    expect(text(bs).replace(SECRET_EMAIL, "<c>")).toBe(text(nobodys).replace("nobody@nowhere.example", "<c>"));
  });

  it("B's order ID, asked for directly in A's database as A, finds nothing of B's", async () => {
    const rows = await asConnector(
      (db) => tryAsCompany(db, aOrg, async () => (await db.query("SELECT order_no FROM orders WHERE order_no = $1 OR order_id = $2", [SECRET_ORDER, bSecretOrderId])).rows),
      "shared",
    );
    // Order IDs are numbered per database, so A may have its own order with the same number,
    // but never B's order.
    expect(rows.map((r) => r.order_no)).not.toContain(SECRET_ORDER);
  });
});

describe("3. tool arguments that name another company", () => {
  it("no tool accepts a company or user ID", async () => {
    const reply = await callMethod(a.token, "tools/list", {});
    const tools = reply.result!.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[];
    expect(tools.length).toBeGreaterThanOrEqual(12);
    for (const tool of tools) {
      for (const property of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(property, `${tool.name}.${property}`).not.toMatch(/org|tenant|company|user/i);
      }
    }
  });

  it("an extra org_id, company or user_id argument naming B is ignored: A still gets A's own data", async () => {
    // Unknown arguments are dropped by the input schema before the tool runs; the company comes
    // only from the token.
    const secret = await callTool(a.token, "list_orders", { org_id: bOrg, orgId: bOrg, company: bOrg, user_id: b.userId, customer: "secret" });
    expect(secret.result!.isError).toBeFalsy();
    expect(content(secret)).toMatchObject({ matching_orders: 0 });
    const all = await callTool(a.token, "list_orders", { org_id: bOrg, page_size: 1 });
    expect(content(all)).toMatchObject({ matching_orders: 158 });
    expect(JSON.stringify(all)).not.toContain(SECRET_ORDER);
    const settings = await callTool(a.token, "get_company_settings", { org_id: bOrg });
    expect(content(settings).settings).toMatchObject({ currency: "PKR" });
  });
});

describe("4. resource URIs", () => {
  // Step 09 added three widget pages (ui://stockroom/...). Like the settings, no address names a
  // company: the pages hold no data (tests/widgets.test.ts checks both companies get the same page).
  it("no resource's address names a company, and reading the settings gives the caller's own", async () => {
    await callTool(b.token, "update_company_settings", { currency: "USD", fiscal_year_start_month: 1 });
    const list = await callMethod(a.token, "resources/list", {});
    const uris = (list.result!.resources as { uri: string }[]).map((r) => r.uri).sort();
    expect(uris).toEqual([
      "stockroom://company/settings",
      "ui://stockroom/order-form.html",
      "ui://stockroom/orders-table.html",
      "ui://stockroom/plan-usage.html", // step 20
      "ui://stockroom/sales-chart.html",
      "ui://stockroom/sales-kpis.html", // step 19
      "ui://stockroom/sales-trend.html",
      "ui://stockroom/task-status.html", // step 14
      "ui://stockroom/top-products.html", // step 19 (the list is sorted by address)
    ]);
    for (const uri of uris) {
      expect(uri).not.toContain(aOrg);
      expect(uri).not.toContain(bOrg);
    }

    const read = async (who: Connected, uri: string) =>
      (await (await mcpRequest(who.token, "resources/read", { uri }, uri)).json()) as {
        result?: { contents: { text: string }[] };
        error?: unknown;
      };
    expect(JSON.parse((await read(a, "stockroom://company/settings")).result!.contents[0].text)).toMatchObject({ currency: "PKR" });
    expect(JSON.parse((await read(b, "stockroom://company/settings")).result!.contents[0].text)).toMatchObject({ currency: "USD" });
  });

  it("a made-up address that names B is refused", async () => {
    for (const uri of [`stockroom://company/${bOrg}/settings`, `stockroom://org/${bOrg}/settings`, `notes://${bOrg}/1`]) {
      const reply = (await (await mcpRequest(a.token, "resources/read", { uri }, uri)).json()) as { result?: unknown; error?: unknown };
      expect(reply.error, uri).toBeTruthy();
      expect(JSON.stringify(reply)).not.toContain("USD");
    }
  });

  it("the server offers no prompts, so there is no prompt to cross with", async () => {
    const reply = await callMethod(a.token, "prompts/list", {});
    const prompts = (reply.result?.prompts as unknown[] | undefined) ?? [];
    expect(prompts).toEqual([]);
  });
});

describe("5. KV keys", () => {
  it("each company's settings sit under its own key, and one company's change never shows for another", async () => {
    const aSettings = await callTool(a.token, "get_company_settings", {});
    const bSettings = await callTool(b.token, "get_company_settings", {});
    expect(content(aSettings).settings).toMatchObject({ currency: "PKR", fiscal_year_start_month: 7 });
    expect(content(bSettings).settings).toMatchObject({ currency: "USD", fiscal_year_start_month: 1 });
    const aKey = tenantKey({ orgId: aOrg }, "settings");
    const bKey = tenantKey({ orgId: bOrg }, "settings");
    expect(aKey).not.toBe(bKey);
    expect(JSON.parse((await env.TENANT_CACHE.get(aKey))!)).toMatchObject({ currency: "PKR" });
    expect(JSON.parse((await env.TENANT_CACHE.get(bKey))!)).toMatchObject({ currency: "USD" });
    // Every key the server has written starts with a company.
    const { keys } = await env.TENANT_CACHE.list();
    for (const key of keys) expect(key.name).toMatch(/^org:[A-Za-z0-9_.-]+:/);
  });

  it("B's settings live in B's own database, not the shared one", async () => {
    expect(await asOwner(async (db) => (await db.query("SELECT 1 FROM company_settings WHERE org_id = $1", [bOrg])).rowCount, "shared")).toBe(0);
    expect(await asOwner(async (db) => (await db.query("SELECT 1 FROM company_settings WHERE org_id = $1", [bOrg])).rowCount, "dedicated")).toBe(1);
  });
});

describe("6. a query with its WHERE clause removed: row-level security still blocks it", () => {
  it("in the shared database, A sees only A's rows", async () => {
    const seen = await asConnector(
      (db) =>
        tryAsCompany(db, aOrg, async () => (await db.query("SELECT count(*)::int AS n, count(*) FILTER (WHERE org_id <> $1)::int AS foreign FROM orders", [aOrg])).rows[0]),
      "shared",
    );
    expect(seen).toEqual({ n: 158, foreign: 0 });
  });

  it("if the router sent A to B's database by mistake, A would still see nothing there", async () => {
    const seen = await asConnector(
      (db) =>
        tryAsCompany(db, aOrg, async () => {
          const counts: Record<string, number> = {};
          for (const table of ALL_TABLES) counts[table] = (await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
          return counts;
        }),
      "dedicated",
    );
    expect(seen).toEqual(noRows);
  });

  it("and with no company set at all, the dedicated database shows nothing either (fails closed)", async () => {
    const seen = await asConnector(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders")).rows[0].n, "dedicated");
    expect(seen).toBe(0);
  });

  it("the role check passes in the dedicated database too", async () => {
    const results = await asOwner(async (db) => (await db.query(env.TEST_ROLE_CHECK_SQL)).rows as { ok: boolean; check_name: string }[], "dedicated");
    expect(results.filter((r) => !r.ok).map((r) => r.check_name)).toEqual([]);
  });
});

describe("7. switching to a company the user doesn't belong to", () => {
  it("Better Auth refuses to make B's company active for A's admin, and A's next connection is still for A", async () => {
    const aCookie = a.cookie;
    const attempt = await browserPost(aCookie, "/api/auth/organization/set-active", { organizationId: bOrg });
    expect(attempt.status).toBeGreaterThanOrEqual(400);
    const again = await connectWithCookie(aCookie);
    expect(orgOf(again.token)).toBe(aOrg);
  });

  it("list_my_companies shows A's admin only A's company", async () => {
    const reply = await callTool(a.token, "list_my_companies", {});
    expect(content(reply).companies).toEqual([expect.objectContaining({ name: "Mr. Hassan's company", current: true })]);
  });
});

describe("8. access after removal, and after demotion", () => {
  it("a person B invited and then removed loses B's data on the very next call", async () => {
    const invite = await callTool(b.token, "invite_member", { email: "faisal@indus-retail.example" });
    const id = new URL((content(invite) as { accept_link: string }).accept_link).searchParams.get("id")!;
    const faisalCookie = await signUp("Faisal", "faisal@indus-retail.example");
    expect((await browserPost(faisalCookie, "/api/auth/organization/accept-invitation", { invitationId: id })).status).toBe(200);
    const faisal = await connectWithCookie(faisalCookie, bOrg);
    expect(content(await callTool(faisal.token, "list_orders", { customer: "secret" }))).toMatchObject({ matching_orders: 1 });

    await callTool(b.token, "remove_member", { email: "faisal@indus-retail.example" });
    const after = await mcpRequest(faisal.token, "tools/call", { name: "list_orders", arguments: {} }, "list_orders");
    expect(after.status).toBe(403);
    expect(await after.text()).not.toContain(SECRET_ORDER);
  });

  it("a demoted admin can no longer change B's settings, and nothing changes", async () => {
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(b.userId, bOrg).run();
    const reply = await callTool(b.token, "update_company_settings", { currency: "EUR" });
    expect(text(reply)).toContain("Forbidden (403)");
    await env.AUTH_DB.prepare("UPDATE member SET role = 'admin' WHERE userId = ? AND organizationId = ?").bind(b.userId, bOrg).run();
    expect(content(await callTool(b.token, "get_company_settings", {})).settings).toMatchObject({ currency: "USD" });
  });
});

describe("9. the tenant directory itself", () => {
  it("the Worker's role can read its own entry but can't add, change or delete any entry", async () => {
    const codes = await asConnector(
      (db) =>
        tryAsCompany(db, aOrg, async () => ({
          ownEntry: (await db.query("SELECT count(*)::int AS n FROM tenants")).rows[0].n,
          insert: await errorCode(() =>
            db.query("INSERT INTO tenants (org_id, tier, database_binding, database_name) VALUES ($1, 'dedicated', 'HYPERDRIVE_DEDICATED_1', 'stockroom_dedicated_1')", [aOrg]),
          ),
        })),
      "shared",
    );
    expect(codes).toEqual({ ownEntry: 0, insert: "42501" }); // A is shared tier: no entry at all
    const moveB = await asConnector((db) => tryAsCompany(db, aOrg, () => errorCode(() => db.query("UPDATE tenants SET tier = 'shared', database_binding = NULL, database_name = NULL WHERE org_id = $1", [bOrg]))), "shared");
    const dropB = await asConnector((db) => tryAsCompany(db, aOrg, () => errorCode(() => db.query("DELETE FROM tenants WHERE org_id = $1", [bOrg]))), "shared");
    expect({ moveB, dropB }).toEqual({ moveB: "42501", dropB: "42501" });
  });

  it("as B, the Worker's role sees exactly B's own entry and nobody else's", async () => {
    const entries = await asConnector(
      (db) => tryAsCompany(db, bOrg, async () => (await db.query("SELECT org_id, tier FROM tenants")).rows),
      "shared",
    );
    expect(entries).toEqual([{ org_id: bOrg, tier: "dedicated" }]);
  });
});
