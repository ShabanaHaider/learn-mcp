// Tests for the four MCP Apps screens:
//   1. the six screen tools point to their pages (_meta.ui.resourceUri), and the descriptions name the screen
//   2. the four ui:// pages are listed and readable, with the MCP Apps type, and are self-contained
//      (nothing loaded from other sites, so the sandbox's rules can't break them)
//   3. the calls the screens make back through the host (next page, filter, create the order, approve,
//      receive) work exactly as the screens send them
//   4. tenant isolation: the reorder form only offers the signed-in company's suppliers and products, and
//      a form submission can't reach another company's supplier
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callMethod, callTool, connectAs, type Connected, type RpcReply } from "./oauth";
import { asOwner, deleteCompany, orgOf, seedCompany } from "./db";

const MCP_APP_TYPE = "text/html;profile=mcp-app";
const SCREENS: Record<string, string> = {
  list_products: "ui://stockroom-inventory/stock-table.html",
  open_reorder_form: "ui://stockroom-inventory/reorder-form.html",
  create_purchase_order: "ui://stockroom-inventory/purchase-order.html",
  show_purchase_order: "ui://stockroom-inventory/purchase-order.html",
  submit_po_draft: "ui://stockroom-inventory/purchase-order.html",
  show_inventory_dashboard: "ui://stockroom-inventory/inventory-dashboard.html",
};
const PAGES = [...new Set(Object.values(SCREENS))];
const B_ONLY_SUPPLIER = "Secret Supplier of Indus";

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
  await seedCompany(aOrg);
  await seedCompany(bOrg);
  await asOwner((db) => db.query("INSERT INTO suppliers (org_id, name, email) VALUES ($1, $2, 'secret@indus.example')", [bOrg, B_ONLY_SUPPLIER]));
});
afterAll(async () => {
  await deleteCompany(aOrg);
  await deleteCompany(bOrg);
  await deleteCompany(emptyOrg);
});

describe("1. tools point to their screens", () => {
  it("each screen tool names its ui:// page", async () => {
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
    expect(describe("list_products")).toContain("STOCK TABLE");
    expect(describe("open_reorder_form")).toContain("REORDER FORM");
    expect(describe("show_purchase_order")).toContain("PURCHASE-ORDER CARD");
    expect(describe("show_inventory_dashboard")).toContain("INVENTORY DASHBOARD");
  });

  it("plain tools have no screen (a text answer is enough)", async () => {
    const tools = (await callMethod(a.token, "tools/list", {})).result!.tools as Tool[];
    for (const name of ["list_suppliers", "suggest_reorders", "approve_purchase_order", "view_po_draft"]) {
      expect(tools.find((t) => t.name === name)!._meta?.ui, name).toBeUndefined();
    }
  });
});

describe("2. the ui:// pages", () => {
  it("are listed with the MCP Apps type", async () => {
    const resources = (await callMethod(a.token, "resources/list", {})).result!.resources as Resource[];
    for (const uri of PAGES) expect(resources.find((r) => r.uri === uri), uri).toMatchObject({ mimeType: MCP_APP_TYPE });
  });

  it("are complete HTML pages that load nothing from other sites", async () => {
    for (const uri of PAGES) {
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
    const uri = SCREENS.list_products;
    const forA = ((await callMethod(a.token, "resources/read", { uri }, uri)).result!.contents as Resource[])[0].text;
    const forB = ((await callMethod(b.token, "resources/read", { uri }, uri)).result!.contents as Resource[])[0].text;
    expect(forA).toBe(forB);
  });
});

describe("3. the calls screens make back through the host", () => {
  it("stock table: Next sends the same filter plus the cursor, and gets the next page", async () => {
    const first = content(await callTool(a.token, "list_products", { page_size: 5 }));
    expect(first.next_cursor).toBeTruthy();
    const second = content(await callTool(a.token, "list_products", { page_size: 5, cursor: first.next_cursor }));
    const skus = (page: Record<string, unknown>) => (page.products as { sku: string }[]).map((p) => p.sku);
    expect(skus(second)).toHaveLength(5);
    expect(skus(second).some((s) => skus(first).includes(s))).toBe(false);
  });

  it("stock table: the 'Low or out' filter shows only those, and the counts agree with the dashboard", async () => {
    const low = content(await callTool(a.token, "list_products", { filter: "low_or_out", page_size: 50 }));
    const statuses = (low.products as { status: string }[]).map((p) => p.status);
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.every((s) => s === "low" || s === "out")).toBe(true);
    const kpis = content(await callTool(a.token, "show_inventory_dashboard", {}));
    expect(kpis.low_count! as number + (kpis.out_count as number)).toBe(statuses.length);
    expect(kpis.products).toBe(12);
  });

  it("reorder form: the options feed straight into create_purchase_order, at the product's cost", async () => {
    const options = content(await callTool(a.token, "open_reorder_form", {})) as {
      suppliers: { name: string }[];
      products: { name: string; supplier: string; unit_cost: number; suggested_qty: number }[];
    };
    const product = options.products.find((p) => p.suggested_qty > 0)!;
    expect(product).toBeDefined();
    const reply = await callTool(a.token, "create_purchase_order", { supplier: product.supplier, items: [{ product: product.name, quantity: 3 }] });
    expect(reply.result!.isError).toBeFalsy();
    const order = content(reply).order as { total: number; status: string; lines: { unit_cost: number }[] };
    expect(order.lines[0].unit_cost).toBe(product.unit_cost);
    expect(order.total).toBe(Math.round(product.unit_cost * 3 * 100) / 100);
    expect(order.status).toBe("submitted"); // no approval limit set: a manager must approve
  });

  it("purchase-order card: Approve, Place, Record payment, then Receive, as the buttons call them, and the stock goes up", async () => {
    const before = (content(await callTool(a.token, "list_products", { search: "OIL-5" })).products as { on_hand: number }[])[0].on_hand;
    const card = content(await callTool(a.token, "show_purchase_order", { po_no: "PO-1003" }));
    expect(card).toMatchObject({ can_approve: true, can_receive: false });
    const approved = content(await callTool(a.token, "approve_purchase_order", { po_no: "PO-1003" }));
    expect(approved).toMatchObject({ order: { status: "approved" }, can_approve: false, can_place: true, can_receive: false });
    const placed = content(await callTool(a.token, "place_purchase_order", { po_no: "PO-1003" }));
    expect(placed).toMatchObject({ order: { status: "placed" }, can_place: false, can_pay: true, can_receive: false });
    const paid = content(await callTool(a.token, "record_po_payment", { po_no: "PO-1003" }));
    expect(paid).toMatchObject({ order: { status: "paid" }, can_pay: false, can_receive: true });
    const received = content(await callTool(a.token, "receive_purchase_order", { po_no: "PO-1003" }));
    expect(received).toMatchObject({ order: { status: "received" }, can_receive: false });
    const after = (content(await callTool(a.token, "list_products", { search: "OIL-5" })).products as { on_hand: number }[])[0].on_hand;
    expect(after).toBe(before + 80); // PO-1003 had 80 tins of Cooking Oil 5L
  });

  it("reorder form: a company with no data gets the 'no products yet' hint instead of an empty form", async () => {
    const reply = await callTool(empty.token, "open_reorder_form", {});
    expect(reply.result!.isError).toBeFalsy();
    expect(reply.result!.content![0].text).toContain("no products yet");
  });
});

describe("4. tenant isolation in the screens", () => {
  it("B's form lists B's own supplier (so the secret really is there)", async () => {
    const options = content(await callTool(b.token, "open_reorder_form", {})) as { suppliers: { name: string }[] };
    expect(options.suppliers.map((s) => s.name)).toContain(B_ONLY_SUPPLIER);
  });

  it("A's form never offers B's supplier, even when pre-filled with it by name", async () => {
    expect(JSON.stringify((await callTool(a.token, "open_reorder_form", {})).result)).not.toContain(B_ONLY_SUPPLIER);
    const prefilled = await callTool(a.token, "open_reorder_form", { supplier: B_ONLY_SUPPLIER });
    expect(JSON.stringify(prefilled.result!.structuredContent)).not.toContain(B_ONLY_SUPPLIER);
  });

  it("a form submission naming B's supplier is refused for A, and saves nothing", async () => {
    const count = () => asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM purchase_orders WHERE org_id = $1", [aOrg])).rows[0].n);
    const before = await count();
    const reply = await callTool(a.token, "create_purchase_order", { supplier: B_ONLY_SUPPLIER, items: [{ product: "RICE-5", quantity: 1 }] });
    expect(reply.result!.isError).toBe(true);
    expect(reply.result!.content![0].text).toContain("No supplier called");
    expect(await count()).toBe(before);
  });

  it("no screen tool accepts a company: an org_id argument is refused or ignored", async () => {
    const reply = await callTool(a.token, "open_reorder_form", { org_id: bOrg } as Record<string, unknown>);
    expect(JSON.stringify(reply.result ?? reply)).not.toContain(B_ONLY_SUPPLIER);
  });
});
