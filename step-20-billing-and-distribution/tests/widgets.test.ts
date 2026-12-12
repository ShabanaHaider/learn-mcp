// Step 09's tests for the MCP Apps widgets:
//   1. the three tools point to their screens (_meta.ui.resourceUri), and create_order has none
//   2. the three ui:// pages are listed and readable, with the MCP Apps type, and are
//      self-contained (nothing loaded from other sites, so the sandbox's rules can't break them)
//   3. the calls the widgets make back through the host (next page, regroup, create the order)
//      work exactly as the widgets send them
//   4. tenant isolation: the order form only offers the signed-in company's customers and
//      products, and a form submission can't reach another company's customer
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callMethod, callTool, connectAs, type Connected, type RpcReply } from "./oauth";
import { asOwner, deleteCompany, makeDedicated, orgOf, seedCompany } from "./db";

const MCP_APP_TYPE = "text/html;profile=mcp-app";
const SCREENS: Record<string, string> = {
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  open_order_form: "ui://stockroom/order-form.html",
  // Step 19: the dashboard tools
  show_sales_kpis: "ui://stockroom/sales-kpis.html",
  show_sales_trend: "ui://stockroom/sales-trend.html",
  show_top_products: "ui://stockroom/top-products.html",
  // Step 20: the plan and usage screen
  get_my_plan: "ui://stockroom/plan-usage.html",
};
const B_ONLY_CUSTOMER = "Secret Customer of Indus";

type Tool = { name: string; description: string; _meta?: Record<string, unknown> };
type Resource = { uri: string; mimeType?: string; text?: string; _meta?: { ui?: { csp?: unknown } } };
const content = (reply: RpcReply) => reply.result!.structuredContent as Record<string, unknown>;

let a: Connected;
let b: Connected;
let empty: Connected;
let aOrg: string;
let bOrg: string;
let emptyOrg: string;

beforeAll(async () => {
  a = await connectAs("Mr. Hassan", "hassan@widgets-a.example");
  b = await connectAs("Imran", "imran@widgets-b.example");
  empty = await connectAs("New Owner", "owner@widgets-empty.example");
  aOrg = orgOf(a.token);
  bOrg = orgOf(b.token);
  emptyOrg = orgOf(empty.token);
  await makeDedicated(bOrg);
  await seedCompany(aOrg, "shared");
  await seedCompany(bOrg, "dedicated");
  // A customer only company B has, in B's own (dedicated) database.
  await asOwner(
    (db) => db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, 'secret@indus.example', 'Quetta')", [bOrg, B_ONLY_CUSTOMER]),
    "dedicated",
  );
});
afterAll(async () => {
  await deleteCompany(aOrg, "shared");
  await deleteCompany(bOrg, "shared");
  await deleteCompany(bOrg, "dedicated");
  await deleteCompany(emptyOrg, "shared");
});

describe("1. tools point to their screens", () => {
  it("list_orders, get_sales_summary and open_order_form each name their ui:// page", async () => {
    const tools = (await callMethod(a.token, "tools/list", {})).result!.tools as Tool[];
    for (const [name, uri] of Object.entries(SCREENS)) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool!._meta).toMatchObject({ ui: { resourceUri: uri }, "ui/resourceUri": uri });
    }
  });

  it("the descriptions say which screen each tool shows, so the model can choose", async () => {
    const tools = (await callMethod(a.token, "tools/list", {})).result!.tools as Tool[];
    const describe = (name: string) => tools.find((t) => t.name === name)!.description;
    expect(describe("list_orders")).toContain("TABLE");
    expect(describe("get_sales_summary")).toContain("BAR CHART");
    expect(describe("open_order_form")).toContain("ORDER-ENTRY FORM");
  });

  it("create_order has no screen of its own (the form calls it)", async () => {
    const tools = (await callMethod(a.token, "tools/list", {})).result!.tools as Tool[];
    expect(tools.find((t) => t.name === "create_order")!._meta?.ui).toBeUndefined();
  });
});

describe("2. the ui:// pages", () => {
  it("are listed with the MCP Apps type", async () => {
    const resources = (await callMethod(a.token, "resources/list", {})).result!.resources as Resource[];
    for (const uri of Object.values(SCREENS)) {
      expect(resources.find((r) => r.uri === uri), uri).toMatchObject({ mimeType: MCP_APP_TYPE });
    }
  });

  it("are complete HTML pages that load nothing from other sites", async () => {
    for (const uri of Object.values(SCREENS)) {
      const reply = await callMethod(a.token, "resources/read", { uri }, uri);
      const [page] = reply.result!.contents as Resource[];
      expect(page.mimeType).toBe(MCP_APP_TYPE);
      expect(page._meta?.ui?.csp).toEqual({ connectDomains: [], resourceDomains: [] });
      const html = page.text!;
      expect(html.startsWith("<!doctype html>")).toBe(true);
      expect(html).toContain('<div id="root">');
      expect(html).not.toMatch(/<script[^>]+src=/i); // no outside scripts
      expect(html).not.toMatch(/<link[^>]+href=/i); // no outside styles
      expect(html.length).toBeLessThan(800_000);
    }
  });

  it("hold no company data: both companies get the very same page", async () => {
    const uri = SCREENS.list_orders;
    const forA = ((await callMethod(a.token, "resources/read", { uri }, uri)).result!.contents as Resource[])[0].text;
    const forB = ((await callMethod(b.token, "resources/read", { uri }, uri)).result!.contents as Resource[])[0].text;
    expect(forA).toBe(forB);
  });
});

describe("3. the calls widgets make back through the host", () => {
  it("orders table: Next sends the same filters plus the cursor, and gets the next page", async () => {
    const first = content(await callTool(a.token, "list_orders", { page_size: 5 }));
    expect(first.next_cursor).toBeTruthy();
    const second = content(await callTool(a.token, "list_orders", { page_size: 5, cursor: first.next_cursor }));
    const numbers = (page: Record<string, unknown>) => (page.orders as { order_no: string }[]).map((o) => o.order_no);
    expect(numbers(second)).toHaveLength(5);
    expect(numbers(second).some((n) => numbers(first).includes(n))).toBe(false);
  });

  it("sales chart: a grouping button keeps the period and changes only group_by", async () => {
    const period = { start_date: "2026-01-01", end_date: "2026-12-31" };
    const byMonth = content(await callTool(a.token, "get_sales_summary", { group_by: "month", ...period }));
    const byProduct = content(await callTool(a.token, "get_sales_summary", { group_by: "product", ...period }));
    expect(byProduct.group_by).toBe("product");
    expect(byProduct.period).toEqual(byMonth.period);
    expect(byProduct.total).toEqual(byMonth.total); // the grand total doesn't depend on the grouping
  });

  it("order form: the options feed straight into create_order, at list prices", async () => {
    const options = content(await callTool(a.token, "open_order_form", {})) as {
      customers: { name: string }[];
      products: { name: string; list_price_pkr: number }[];
    };
    const product = options.products[0];
    const reply = await callTool(a.token, "create_order", { customer: options.customers[0].name, items: [{ product: product.name, quantity: 3 }] });
    expect(reply.result!.isError).toBeFalsy();
    const order = content(reply) as { total_pkr: number; lines: { unit_price_pkr: number }[] };
    expect(order.lines[0].unit_price_pkr).toBe(product.list_price_pkr);
    expect(order.total_pkr).toBe(product.list_price_pkr * 3);
  });

  it("order form: a company with no data gets the 'no data yet' hint instead of an empty form", async () => {
    const reply = await callTool(empty.token, "open_order_form", {});
    expect(reply.result!.isError).toBeFalsy();
    expect(reply.result!.content![0].text).toContain("no sales data yet");
  });
});

describe("4. tenant isolation in the widgets", () => {
  it("B's form lists B's own customer (so the secret really is there)", async () => {
    const options = content(await callTool(b.token, "open_order_form", {})) as { customers: { name: string }[] };
    expect(options.customers.map((c) => c.name)).toContain(B_ONLY_CUSTOMER);
  });

  it("A's form never offers B's customer", async () => {
    const reply = await callTool(a.token, "open_order_form", {});
    expect(JSON.stringify(reply.result)).not.toContain(B_ONLY_CUSTOMER);
  });

  it("A's form, pre-filled with B's customer by name, still doesn't reveal it", async () => {
    const reply = await callTool(a.token, "open_order_form", { customer: B_ONLY_CUSTOMER });
    expect(JSON.stringify(reply.result!.structuredContent)).not.toContain(B_ONLY_CUSTOMER);
  });

  it("a form submission naming B's customer is refused for A, and saves nothing", async () => {
    const before = await asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [aOrg])).rows[0].n);
    const reply = await callTool(a.token, "create_order", { customer: B_ONLY_CUSTOMER, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    expect(reply.result!.isError).toBe(true);
    expect(reply.result!.content![0].text).toContain("No customer called");
    const after = await asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [aOrg])).rows[0].n);
    expect(after).toBe(before);
  });

  it("no widget tool accepts a company: an org_id argument is refused or ignored", async () => {
    const reply = await callTool(a.token, "open_order_form", { org_id: bOrg } as Record<string, unknown>);
    expect(JSON.stringify(reply.result ?? reply)).not.toContain(B_ONLY_CUSTOMER);
  });
});
