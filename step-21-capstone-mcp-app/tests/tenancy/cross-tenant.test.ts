// The cross-tenant suite (book lessons 18.13 and 19.12): act as one company and try every way
// across the line to another. Every attempt must FAIL; the test passes only if it does.
//
// Two companies on the shared tier (shared tables, row-level security):
//   A  Hassan Wholesale
//   B  Indus Retail
// Both get the same sample data (so both have PO-1001 to PO-1003, with the SAME numbers but different
// rows). B also gets a secret supplier, a secret product and a secret purchase order (PO-7777) that
// exist nowhere else, so any leak of B's data to A is easy to spot.
//
// The attempts:
//   1. guessed names and numbers: B's supplier, product and order number, through every tool
//   2. the same order number in both companies: each company acts on its OWN order only
//   3. tool arguments that name another company: ignored, and no tool even accepts one
//   4. resource and skill addresses: no address names a company, and a made-up one is refused
//   5. KV keys and Durable Object names: each company's settings and drafts under its own name
//   6. a query with its WHERE clause removed: row-level security still blocks it (and with no company set)
//   7. switching to a company the user doesn't belong to
//   8. access after removal, and after demotion
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tenantKey, tenantObjectName } from "../../src/tenant";
import { userState } from "../../src/user-state";
import { browserPost, callMethod, callTool, connectAs, connectWithCookie, mcpRequest, signUp, type Connected, type RpcReply } from "../oauth";
import { asConnector, asOwner, deleteCompany, errorCode, orgOf, seedCompany, tryAsCompany } from "../db";

const content = (reply: RpcReply) => reply.result!.structuredContent as Record<string, unknown>;
const text = (reply: RpcReply) => reply.result!.content![0].text;

const SECRET_SUPPLIER = "Indus Secret Saffron Co";
const SECRET_PRODUCT = "Kashmiri Saffron 10g";
const SECRET_SKU = "SAFFRON-10";
const SECRET_PO = "PO-7777";
const ALL_TABLES = ["suppliers", "products", "purchase_orders", "purchase_order_lines", "stock_movements", "company_settings", "company_playbooks"];

let a: Connected; // Hassan, manager of A
let b: Connected; // Imran, manager of B
let aOrg: string;
let bOrg: string;

beforeAll(async () => {
  a = await connectAs("Mr. Hassan", "hassan@hassan-wholesale.example");
  b = await connectAs("Imran", "imran@indus-retail.example");
  aOrg = orgOf(a.token);
  bOrg = orgOf(b.token);
  await seedCompany(aOrg);
  await seedCompany(bOrg);
  await asOwner(async (db) => {
    const s = await db.query("INSERT INTO suppliers (org_id, name, email, lead_time_days) VALUES ($1, $2, 'saffron@indus.example', 9) RETURNING supplier_id", [bOrg, SECRET_SUPPLIER]);
    const p = await db.query(
      "INSERT INTO products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, supplier_id) VALUES ($1, $2, $3, 'tin', 42, 5, 10, $4) RETURNING product_id",
      [bOrg, SECRET_SKU, SECRET_PRODUCT, s.rows[0].supplier_id],
    );
    const po = await db.query(
      "INSERT INTO purchase_orders (org_id, po_no, supplier_id, status, notes, created_by) VALUES ($1, $2, $3, 'submitted', 'Secret order', 'seed') RETURNING po_id",
      [bOrg, SECRET_PO, s.rows[0].supplier_id],
    );
    await db.query("INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost) VALUES ($1, $2, $3, 7, 42)", [bOrg, po.rows[0].po_id, p.rows[0].product_id]);
  });
});
afterAll(async () => {
  await deleteCompany(aOrg);
  await deleteCompany(bOrg);
});

const SECRETS = [SECRET_SUPPLIER, SECRET_PRODUCT, SECRET_SKU, SECRET_PO, "Saffron", "saffron@indus.example"];
const expectNoSecret = (value: unknown, label = "") => {
  const json = JSON.stringify(value);
  for (const s of SECRETS) expect(json, `${label} leaks ${s}`).not.toContain(s);
};

describe("1. guessed names and numbers, through every tool", () => {
  it("B really has the secrets (so the checks below can't pass by accident)", async () => {
    expect(content(await callTool(b.token, "list_products", { search: "saffron" }))).toMatchObject({ matching_products: 1 });
    expect(content(await callTool(b.token, "show_purchase_order", { po_no: SECRET_PO })).order).toMatchObject({ status: "submitted" });
  });

  it("no read tool shows A anything of B's", async () => {
    for (const [tool, args] of [
      ["list_products", { search: "saffron" }],
      ["list_products", { supplier: "secret" }],
      ["list_products", { page_size: 50 }],
      ["list_suppliers", {}],
      ["list_purchase_orders", { status: "all", limit: 50 }],
      ["suggest_reorders", {}],
      ["open_reorder_form", { supplier: SECRET_SUPPLIER }],
      ["show_inventory_dashboard", {}],
    ] as const) {
      const reply = await callTool(a.token, tool, args);
      expect(reply.result?.isError, tool).toBeFalsy();
      expectNoSecret(reply.result, tool);
    }
    expect(content(await callTool(a.token, "list_products", { page_size: 1 }))).toMatchObject({ matching_products: 12 });
  });

  it("A asking for B's order number gets exactly the same 'not found' as for an order that exists nowhere", async () => {
    const bs = await callTool(a.token, "show_purchase_order", { po_no: SECRET_PO });
    const nobodys = await callTool(a.token, "show_purchase_order", { po_no: "PO-9999" });
    expect(bs.result!.isError).toBe(true);
    expect(text(bs).replace(SECRET_PO, "<po>")).toBe(text(nobodys).replace("PO-9999", "<po>"));
    for (const tool of ["approve_purchase_order", "place_purchase_order", "record_po_payment", "receive_purchase_order", "cancel_purchase_order"]) {
      const reply = await callTool(a.token, tool, { po_no: SECRET_PO });
      expect(reply.result!.isError, tool).toBe(true);
    }
    expect(content(await callTool(b.token, "show_purchase_order", { po_no: SECRET_PO })).order).toMatchObject({ status: "submitted" });
  });

  it("A ordering from B's supplier, or B's product, is refused exactly like a name that exists nowhere", async () => {
    const order = (supplier: string, product: string) => callTool(a.token, "create_purchase_order", { supplier, items: [{ product, quantity: 1 }] });
    const bsSupplier = await order(SECRET_SUPPLIER, "RICE-5");
    const nobodysSupplier = await order("Nobody Trading Co", "RICE-5");
    expect(bsSupplier.result!.isError).toBe(true);
    expect(text(bsSupplier).replace(SECRET_SUPPLIER, "<s>")).toBe(text(nobodysSupplier).replace("Nobody Trading Co", "<s>"));
    const bsProduct = await callTool(a.token, "record_stock_movement", { product: SECRET_SKU, kind: "adjustment", quantity: 1 });
    expect(bsProduct.result!.isError).toBe(true);
    expectNoSecret(text(bsProduct).replace(SECRET_SKU.toLowerCase(), ""), "the refusal");
    const draft = await callTool(a.token, "add_to_po_draft", { supplier: SECRET_SUPPLIER });
    expect(draft.result!.isError).toBe(true);
  });

  it("A adding a supplier or product with B's names makes A's OWN row; B's stays untouched", async () => {
    const added = await callTool(a.token, "add_supplier", { name: SECRET_SUPPLIER, email: "copycat@hassan.example", lead_time_days: 2 });
    expect(added.result!.isError, text(added)).toBeFalsy();
    const bSuppliers = content(await callTool(b.token, "list_suppliers", {})).suppliers as { name: string; email: string }[];
    expect(bSuppliers.find((s) => s.name === SECRET_SUPPLIER)).toMatchObject({ email: "saffron@indus.example" });
    expect(JSON.stringify(bSuppliers)).not.toContain("copycat@hassan.example");
  });
});

describe("2. the same order number in both companies", () => {
  it("A approving PO-1003 approves A's order, never B's", async () => {
    expect(content(await callTool(a.token, "approve_purchase_order", { po_no: "PO-1003" })).order).toMatchObject({ status: "approved" });
    expect(content(await callTool(b.token, "show_purchase_order", { po_no: "PO-1003" })).order).toMatchObject({ status: "submitted" });
  });

  it("A receiving PO-1002 adds stock to A only", async () => {
    const teaOf = async (who: Connected) => (content(await callTool(who.token, "list_products", { search: "TEA-GRN" })).products as { on_hand: number }[])[0].on_hand;
    const bBefore = await teaOf(b);
    expect(content(await callTool(a.token, "receive_purchase_order", { po_no: "PO-1002" })).order).toMatchObject({ status: "received" });
    expect(await teaOf(a)).toBe(80);
    expect(await teaOf(b)).toBe(bBefore);
  });

  it("each company's next order number comes from its own orders", async () => {
    const make = async (who: Connected) =>
      (content(await callTool(who.token, "create_purchase_order", { supplier: "Indus Tea House", items: [{ product: "TEA-500", quantity: 1 }] })).order as { po_no: string }).po_no;
    expect(await make(a)).toBe("PO-1004");
    expect(await make(b)).toBe("PO-7778"); // after B's own highest number, PO-7777
  });
});

describe("3. tool arguments that name another company", () => {
  it("no tool accepts a company or user ID", async () => {
    const tools = (await callMethod(a.token, "tools/list", {})).result!.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[];
    expect(tools.length).toBe(29);
    for (const tool of tools) {
      for (const property of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(property, `${tool.name}.${property}`).not.toMatch(/org|tenant|company|user/i);
      }
    }
  });

  it("an extra org_id, company or user_id argument naming B is ignored: A still gets A's own data", async () => {
    const reply = await callTool(a.token, "list_products", { org_id: bOrg, orgId: bOrg, company: bOrg, user_id: b.userId, search: "saffron" });
    expect(reply.result!.isError).toBeFalsy();
    expect(content(reply)).toMatchObject({ matching_products: 0 });
    const po = await callTool(a.token, "show_purchase_order", { po_no: SECRET_PO, org_id: bOrg } as Record<string, unknown>);
    // The refusal repeats the number A typed, and nothing else of B's.
    expect(po.result!.isError).toBe(true);
    expectNoSecret(JSON.stringify(po.result).replaceAll(SECRET_PO, "<typed>"), "show_purchase_order with org_id");
  });
});

describe("4. resource and skill addresses", () => {
  it("no resource's address names a company, and both companies see the same list", async () => {
    const listOf = async (who: Connected) => ((await callMethod(who.token, "resources/list", {})).result!.resources as { uri: string }[]).map((r) => r.uri).sort();
    const uris = await listOf(a);
    expect(uris).toEqual([
      "ui://stockroom-inventory/inventory-dashboard.html",
      "ui://stockroom-inventory/purchase-order.html",
      "ui://stockroom-inventory/reorder-form.html",
      "ui://stockroom-inventory/stock-table.html",
    ]);
    expect(await listOf(b)).toEqual(uris);
    for (const uri of uris) expect(uri).not.toMatch(new RegExp(`${aOrg}|${bOrg}`));
  });

  it("a made-up address that names B is refused", async () => {
    for (const uri of [`ui://stockroom-inventory/${bOrg}/stock-table.html`, `skill://stockroom/company-playbook/${bOrg}/SKILL.md`, `stockroom://org/${bOrg}/settings`]) {
      const reply = (await (await mcpRequest(a.token, "resources/read", { uri }, uri)).json()) as { result?: unknown; error?: unknown };
      expect(reply.error, uri).toBeTruthy();
    }
  });

  it("the server offers no prompts, so there is no prompt to cross with", async () => {
    const reply = await callMethod(a.token, "prompts/list", {});
    expect((reply.result?.prompts as unknown[] | undefined) ?? []).toEqual([]);
  });
});

describe("5. KV keys and Durable Object names", () => {
  it("each company's settings sit under its own key, and one company's change never shows for another", async () => {
    await callTool(b.token, "update_company_settings", { currency: "PKR" });
    expect(content(await callTool(a.token, "get_company_settings", {})).settings).toMatchObject({ currency: "USD" });
    expect(content(await callTool(b.token, "get_company_settings", {})).settings).toMatchObject({ currency: "PKR" });
    const aKey = tenantKey({ orgId: aOrg }, "settings");
    const bKey = tenantKey({ orgId: bOrg }, "settings");
    expect(JSON.parse((await env.TENANT_CACHE.get(aKey))!)).toMatchObject({ currency: "USD" });
    expect(JSON.parse((await env.TENANT_CACHE.get(bKey))!)).toMatchObject({ currency: "PKR" });
    // Every key the server has written starts with a company.
    const { keys } = await env.TENANT_CACHE.list();
    for (const key of keys) expect(key.name).toMatch(/^org:[A-Za-z0-9_.-]+:/);
  });

  it("each person's draft lives in their own object: B's draft never shows for A", async () => {
    await callTool(b.token, "add_to_po_draft", { supplier: SECRET_SUPPLIER, items: [{ product: SECRET_SKU, quantity: 3 }] });
    const aView = await callTool(a.token, "view_po_draft", {});
    expect(content(aView)).toMatchObject({ has_draft: false });
    expectNoSecret(aView.result, "A's draft");
    expect(content(await callTool(b.token, "view_po_draft", {}))).toMatchObject({ has_draft: true, supplier: SECRET_SUPPLIER });
    expect(tenantObjectName({ orgId: aOrg, userId: a.userId })).not.toBe(tenantObjectName({ orgId: bOrg, userId: b.userId }));
    expect(await userState({ orgId: aOrg, userId: a.userId }).getDraft()).toBeNull();
    await callTool(b.token, "clear_po_draft", {});
  });
});

describe("6. a query with its WHERE clause removed: row-level security still blocks it", () => {
  it("as A, every table shows only A's rows", async () => {
    const seen = await asConnector((db) =>
      tryAsCompany(db, aOrg, async () => {
        const foreign: Record<string, number> = {};
        for (const table of ALL_TABLES) foreign[table] = (await db.query(`SELECT count(*) FILTER (WHERE org_id <> $1)::int AS n FROM ${table}`, [aOrg])).rows[0].n;
        return foreign;
      }),
    );
    expect(seen).toEqual(Object.fromEntries(ALL_TABLES.map((t) => [t, 0])));
  });

  it("as A, B's secret order can't be found even by its own number, and can't be changed", async () => {
    const result = await asConnector((db) =>
      tryAsCompany(db, aOrg, async () => ({
        found: (await db.query("SELECT po_no FROM purchase_orders WHERE po_no = $1", [SECRET_PO])).rowCount,
        update: (await db.query("UPDATE purchase_orders SET status = 'cancelled', cancelled_by = 'x', cancelled_at = now() WHERE po_no = $1", [SECRET_PO])).rowCount,
      })),
    );
    expect(result).toEqual({ found: 0, update: 0 });
  });

  it("as A, a row written with B's company is refused (WITH CHECK)", async () => {
    const code = await asConnector((db) =>
      tryAsCompany(db, aOrg, () => errorCode(() => db.query("INSERT INTO suppliers (org_id, name, email) VALUES ($1, 'Planted', 'x@y.example')", [bOrg]))),
    );
    expect(code).toBe("42501");
  });

  it("with no company set at all, the Worker's role sees nothing (fails closed)", async () => {
    const seen = await asConnector((db) => tryAsCompany(db, null, async () => (await db.query("SELECT count(*)::int AS n FROM products")).rows[0].n));
    expect(seen).toBe(0);
  });

  it("the Worker's role can't delete or truncate anything, even its own company's rows", async () => {
    // One transaction per attempt: after a refusal, Postgres refuses everything else in the same transaction.
    const attempt = (sql: string) => asConnector((db) => tryAsCompany(db, aOrg, () => errorCode(() => db.query(sql))));
    expect({
      deleteMovements: await attempt("DELETE FROM stock_movements"),
      updateMovements: await attempt("UPDATE stock_movements SET quantity = 1"),
      deleteOrders: await attempt("DELETE FROM purchase_orders"),
      truncateProducts: await attempt("TRUNCATE products CASCADE"),
    }).toEqual({ deleteMovements: "42501", updateMovements: "42501", deleteOrders: "42501", truncateProducts: "42501" });
  });

  it("the role check passes: no role can skip row-level security", async () => {
    const results = await asOwner(async (db) => (await db.query(env.TEST_ROLE_CHECK_SQL)).rows as { ok: boolean; check_name: string }[]);
    expect(results.length).toBeGreaterThan(20);
    expect(results.filter((r) => !r.ok).map((r) => r.check_name)).toEqual([]);
  });
});

describe("7. switching to a company the user doesn't belong to", () => {
  it("Better Auth refuses to make B's company active for A's manager, and A's next connection is still for A", async () => {
    const attempt = await browserPost(a.cookie, "/api/auth/organization/set-active", { organizationId: bOrg });
    expect(attempt.status).toBeGreaterThanOrEqual(400);
    expect(orgOf((await connectWithCookie(a.cookie)).token)).toBe(aOrg);
  });

  it("list_my_companies shows A's manager only A's company", async () => {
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
    expect(content(await callTool(faisal.token, "list_products", { search: "saffron" }))).toMatchObject({ matching_products: 1 });

    await callTool(b.token, "remove_member", { email: "faisal@indus-retail.example" });
    const after = await mcpRequest(faisal.token, "tools/call", { name: "list_products", arguments: {} }, "list_products");
    expect(after.status).toBe(403);
    expect(await after.text()).not.toContain("Saffron");
  });

  it("a demoted manager can no longer approve B's orders or change B's settings, and nothing changes", async () => {
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(b.userId, bOrg).run();
    try {
      expect(text(await callTool(b.token, "approve_purchase_order", { po_no: SECRET_PO }))).toContain("Forbidden (403)");
      expect(text(await callTool(b.token, "update_company_settings", { currency: "EUR" }))).toContain("Forbidden (403)");
      // Staff can still read and record stock: the demotion removed only the manager's rights.
      expect((await callTool(b.token, "list_products", { page_size: 1 })).result!.isError).toBeFalsy();
    } finally {
      await env.AUTH_DB.prepare("UPDATE member SET role = 'admin' WHERE userId = ? AND organizationId = ?").bind(b.userId, bOrg).run();
    }
    expect(content(await callTool(b.token, "show_purchase_order", { po_no: SECRET_PO })).order).toMatchObject({ status: "submitted" });
    expect(content(await callTool(b.token, "get_company_settings", {})).settings).toMatchObject({ currency: "PKR" });
  });
});
