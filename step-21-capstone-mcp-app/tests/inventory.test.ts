// Tests for the CORE of Stockroom Inventory (src/inventory.ts and its tools), on the sample company:
//   1. stock on hand is the sum of the movements, and the statuses (ok, low, out) follow the reorder points
//   2. recording sales and adjustments: never below zero, even with simultaneous sales
//   3. the purchase-order lifecycle: submitted -> approved -> placed -> paid -> received (stock goes up), or cancelled before payment,
//      every wrong move refused, and who may do what (staff vs manager)
//   4. the approval limit in the company playbook: small orders are approved automatically
//   5. reorder suggestions count what is already on order, so nothing is suggested twice
//   6. managers add suppliers and products; staff can't
//   7. costs are for managers only: staff see products and quantities, never a price or a total
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { tenantObjectName } from "../src/tenant";
import type { UserState } from "../src/user-state";
import { AUTO_APPROVER, cancelPurchaseOrder, decodeCursor } from "../src/inventory";
import { browserPost, callTool, connectAs, connectWithCookie, signUp, type Connected, type RpcReply } from "./oauth";
import { asOwner, deleteCompany, orgOf, seedCompany } from "./db";

const content = (reply: RpcReply) => reply.result!.structuredContent as Record<string, unknown>;
const text = (reply: RpcReply) => reply.result!.content![0].text;
type Product = { sku: string; on_hand: number; on_order: number; status: string };
type Order = { po_no: string; status: string; total: number; approved_at: string | null; approved_automatically: boolean; expected_by: string | null };

let manager: Connected;
let staff: Connected;
let orgId: string;

async function product(sku: string): Promise<Product> {
  const page = content(await callTool(manager.token, "list_products", { search: sku }));
  return (page.products as Product[]).find((p) => p.sku === sku)!;
}
const order = async (po: string) => content(await callTool(manager.token, "show_purchase_order", { po_no: po })).order as Order;

beforeAll(async () => {
  manager = await connectAs("Sara Khan", "sara@inventory-core.example");
  orgId = orgOf(manager.token);
  await seedCompany(orgId);
  // A staff member, joined the way a real invitation works.
  const invite = await callTool(manager.token, "invite_member", { email: "bilal@inventory-core.example" });
  const id = new URL((content(invite) as { accept_link: string }).accept_link).searchParams.get("id")!;
  const cookie = await signUp("Bilal", "bilal@inventory-core.example");
  expect((await browserPost(cookie, "/api/auth/organization/accept-invitation", { invitationId: id })).status).toBe(200);
  staff = await connectWithCookie(cookie, orgId);
});
afterAll(() => deleteCompany(orgId));
// These tests make many changes in a row, far more than the 20 per minute a real person may make. The rate
// limit has its own tests (tests/user-state.test.ts), so here each test starts with a fresh allowance.
beforeEach(async () => {
  for (const who of [manager, staff]) {
    const stub = env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName({ orgId, userId: who.userId })));
    await runInDurableObject(stub, (_i: UserState, ctx) => void ctx.storage.kv.delete("writes"));
  }
});

describe("1. stock on hand and status", () => {
  it("is the sum of the movements, and follows the reorder points", async () => {
    // RICE-5: 160 opening - 130 sold = 30, reorder point 40 -> low. OIL-5: 90 - 90 = 0 -> out.
    expect(await product("RICE-5")).toMatchObject({ on_hand: 30, status: "low", on_order: 0 });
    expect(await product("OIL-5")).toMatchObject({ on_hand: 0, status: "out", on_order: 80 }); // PO-1003 is on its way
    // TAPE-48: 150 opening + 120 received on PO-1001 = 270.
    expect(await product("TAPE-48")).toMatchObject({ on_hand: 270, status: "ok" });
  });

  it("pages through the catalogue with a cursor that only says where to continue", async () => {
    const first = content(await callTool(manager.token, "list_products", { page_size: 10 }));
    expect(first).toMatchObject({ matching_products: 12, next_cursor: "o:10" });
    const second = content(await callTool(manager.token, "list_products", { page_size: 10, cursor: first.next_cursor }));
    expect((second.products as unknown[]).length).toBe(2);
    expect(second.next_cursor).toBeNull();
    expect(decodeCursor("o:10")).toBe(10);
    expect(decodeCursor("garbage")).toBeNull();
    expect((await callTool(manager.token, "list_products", { cursor: "garbage" })).result!.isError).toBe(true);
  });
});

describe("2. recording sales and adjustments", () => {
  it("a sale takes stock out and an adjustment can add or remove, by name or SKU", async () => {
    const before = (await product("SUGAR-5")).on_hand;
    const sold = await callTool(staff.token, "record_stock_movement", { product: "sugar 5kg", kind: "sale", quantity: 5 });
    expect(sold.result!.isError, text(sold)).toBeFalsy();
    await callTool(staff.token, "record_stock_movement", { product: "SUGAR-5", kind: "adjustment", quantity: -2, note: "Two bags torn" });
    await callTool(staff.token, "record_stock_movement", { product: "SUGAR-5", kind: "adjustment", quantity: 1, note: "Found one in the back" });
    expect((await product("SUGAR-5")).on_hand).toBe(before - 6);
  });

  it("a sale is always a positive number of units sold, and never takes stock below zero", async () => {
    expect((await callTool(staff.token, "record_stock_movement", { product: "RICE-5", kind: "sale", quantity: -5 })).result!.isError).toBe(true);
    const tooMany = await callTool(staff.token, "record_stock_movement", { product: "RICE-5", kind: "sale", quantity: 31 });
    expect(tooMany.result!.isError).toBe(true);
    expect(text(tooMany)).toMatch(/30/); // says how many there are
    expect((await product("RICE-5")).on_hand).toBe(30);
  });

  it("ten simultaneous sales of 5 against 30 in stock: exactly six succeed, and stock ends at zero, never below", async () => {
    const replies = await Promise.all(
      Array.from({ length: 10 }, () => callTool(staff.token, "record_stock_movement", { product: "RICE-5", kind: "sale", quantity: 5 })),
    );
    expect(replies.filter((r) => !r.result!.isError)).toHaveLength(6);
    expect((await product("RICE-5")).on_hand).toBe(0);
  });
});

describe("3. the purchase-order lifecycle", () => {
  it("staff can create and receive, but only a manager can approve or cancel", async () => {
    const created = await callTool(staff.token, "create_purchase_order", {
      supplier: "Punjab Grain Traders",
      items: [{ product: "RICE-5", quantity: 100 }, { product: "ATTA-10", quantity: 20 }],
      notes: "Before Eid",
    });
    expect(created.result!.isError, text(created)).toBeFalsy();
    const po = content(created).order as Order;
    // Staff never see what the order costs (section 7); the manager sees the real total.
    expect(po).toMatchObject({ status: "submitted", total: null, approved_at: null });
    expect(await order(po.po_no)).toMatchObject({ total: 100 * 9.5 + 20 * 6.2 });
    expect(content(created)).toMatchObject({ can_approve: false, can_receive: false }); // staff: no approve button

    expect(text(await callTool(staff.token, "approve_purchase_order", { po_no: po.po_no }))).toContain("Forbidden (403)");
    expect(text(await callTool(staff.token, "cancel_purchase_order", { po_no: po.po_no }))).toContain("Forbidden (403)");
    // Receiving before approval is refused.
    expect((await callTool(staff.token, "receive_purchase_order", { po_no: po.po_no })).result!.isError).toBe(true);
    expect((await product("RICE-5")).on_order).toBe(100);

    const approved = content(await callTool(manager.token, "approve_purchase_order", { po_no: po.po_no.toLowerCase() })).order as Order;
    expect(approved).toMatchObject({ status: "approved", approved_automatically: false, expected_by: null });
    // A second approval is refused, not repeated.
    expect((await callTool(manager.token, "approve_purchase_order", { po_no: po.po_no })).result!.isError).toBe(true);

    // Approval is not delivery: it must be placed with the supplier and paid first, and each refusal says what's next.
    const early = await callTool(staff.token, "receive_purchase_order", { po_no: po.po_no });
    expect(early.result!.isError).toBe(true);
    expect(text(early)).toContain("place_purchase_order");
    expect((await callTool(manager.token, "record_po_payment", { po_no: po.po_no })).result!.isError).toBe(true); // not placed yet

    const placed = await callTool(staff.token, "place_purchase_order", { po_no: po.po_no }); // staff may place
    expect(placed.result!.isError, text(placed)).toBeFalsy();
    expect(content(placed).order).toMatchObject({ status: "placed" });
    expect((content(placed).order as Order).expected_by).toMatch(/^\d{4}-\d{2}-\d{2}/); // placed date + the supplier's 5-day lead time
    expect((await callTool(staff.token, "place_purchase_order", { po_no: po.po_no })).result!.isError).toBe(true); // not twice
    expect(text(await callTool(staff.token, "receive_purchase_order", { po_no: po.po_no }))).toContain("paid first");

    // Paying is money: managers only.
    expect(text(await callTool(staff.token, "record_po_payment", { po_no: po.po_no }))).toContain("Forbidden (403)");
    const paid = await callTool(manager.token, "record_po_payment", { po_no: po.po_no });
    expect(paid.result!.isError, text(paid)).toBeFalsy();
    expect(content(paid)).toMatchObject({ order: { status: "paid" }, can_pay: false, can_receive: true });
    expect((await product("RICE-5")).on_order).toBe(100); // still on its way until it is received
    // Once paid, it can't be cancelled: the money has gone.
    await expect(asOwner((db) => cancelPurchaseOrder(db, orgId, manager.userId, po.po_no))).rejects.toThrow(/already been paid/);

    const before = await product("RICE-5");
    const received = content(await callTool(staff.token, "receive_purchase_order", { po_no: po.po_no })).order as Order;
    expect(received.status).toBe("received");
    expect(await product("RICE-5")).toMatchObject({ on_hand: before.on_hand + 100, on_order: 0 });
    // Received twice? Refused, and the stock isn't added twice.
    expect((await callTool(staff.token, "receive_purchase_order", { po_no: po.po_no })).result!.isError).toBe(true);
    expect((await product("RICE-5")).on_hand).toBe(before.on_hand + 100);
    // A received order can't be cancelled.
    expect((await callTool(manager.token, "cancel_purchase_order", { po_no: po.po_no })).result!.isError).toBe(true);
  });

  it("a cancelled order is no longer on order, and can't be approved or received afterwards", async () => {
    expect((await product("OIL-5")).on_order).toBe(80);
    const cancelled = await callTool(manager.token, "cancel_purchase_order", { po_no: "PO-1003" });
    expect(content(cancelled).order).toMatchObject({ status: "cancelled" });
    expect((await product("OIL-5")).on_order).toBe(0);
    expect((await callTool(manager.token, "approve_purchase_order", { po_no: "PO-1003" })).result!.isError).toBe(true);
    expect((await callTool(staff.token, "receive_purchase_order", { po_no: "PO-1003" })).result!.isError).toBe(true);
  });

  it("lists orders by status, newest first", async () => {
    const all = content(await callTool(manager.token, "list_purchase_orders", { status: "all" })).orders as { po_no: string; status: string }[];
    expect(all.length).toBeGreaterThanOrEqual(4);
    expect(all.map((o) => o.po_no)).toEqual([...all.map((o) => o.po_no)].sort().reverse());
    const open = content(await callTool(manager.token, "list_purchase_orders", {})).orders as { status: string }[];
    expect(open.every((o) => ["submitted", "approved", "placed", "paid"].includes(o.status))).toBe(true);
  });
});

describe("4. the approval limit", () => {
  it("with a limit of 500, a 300 order is approved automatically and a 600 order waits for a manager", async () => {
    await callTool(manager.token, "update_company_playbook", { approval_limit: 500 });
    const small = content(await callTool(staff.token, "create_purchase_order", { supplier: "Indus Tea House", items: [{ product: "TEA-500", quantity: 93 }] })).order as Order;
    expect((await order(small.po_no)).total).toBeCloseTo(297.6); // the manager's view: staff see no totals
    expect(small).toMatchObject({ status: "approved", approved_automatically: true });
    const big = content(await callTool(staff.token, "create_purchase_order", { supplier: "Indus Tea House", items: [{ product: "TEA-500", quantity: 200 }] })).order as Order;
    expect(big).toMatchObject({ status: "submitted", approved_at: null, approved_automatically: false });
    await callTool(manager.token, "update_company_playbook", { approval_limit: null });
  });

  it("the automatic approval is in the audit trail of the order, never hidden", async () => {
    const row = await asOwner(async (db) => (await db.query("SELECT approved_by FROM purchase_orders WHERE org_id = $1 AND approved_by = $2 LIMIT 1", [orgId, AUTO_APPROVER])).rows[0]);
    expect(row).toEqual({ approved_by: AUTO_APPROVER });
  });
});

describe("5. reorder suggestions", () => {
  it("suggests what is at or below its reorder point, grouped by supplier, at the reorder quantity", async () => {
    const reply = await callTool(manager.token, "suggest_reorders", {});
    const groups = content(reply).suggestions as { supplier: string; lines: { sku: string; quantity: number }[] }[];
    const skus = groups.flatMap((g) => g.lines.map((l) => l.sku));
    expect(skus).toContain("OIL-5"); // out of stock, and its order was cancelled
    for (const g of groups) for (const l of g.lines) expect(l.quantity).toBeGreaterThan(0);
  });

  it("counts stock already on order, so an order on its way is never suggested twice", async () => {
    const skusNow = async () =>
      ((content(await callTool(manager.token, "suggest_reorders", {})).suggestions as { lines: { sku: string }[] }[]).flatMap((g) => g.lines.map((l) => l.sku)));
    expect(await skusNow()).toContain("OIL-5");
    await callTool(staff.token, "create_purchase_order", { supplier: "Karachi Oil Mills", items: [{ product: "OIL-5", quantity: 80 }] });
    expect(await skusNow()).not.toContain("OIL-5");
  });
});

describe("6. managers add suppliers and products", () => {
  it("a manager adds a supplier, then a product with opening stock; staff can't do either", async () => {
    expect(text(await callTool(staff.token, "add_supplier", { name: "Sindh Spices", email: "orders@sindh-spices.example" }))).toContain("Forbidden (403)");
    const supplier = await callTool(manager.token, "add_supplier", { name: "Sindh Spices", email: "orders@sindh-spices.example", lead_time_days: 6 });
    expect(supplier.result!.isError, text(supplier)).toBeFalsy();
    // The same name twice is refused.
    expect((await callTool(manager.token, "add_supplier", { name: "sindh spices", email: "x@sindh-spices.example" })).result!.isError).toBe(true);

    const args = { sku: "chilli-200", name: "Red Chilli Powder 200g", unit: "pack", unit_cost: 1.5, reorder_point: 40, reorder_qty: 100, supplier: "Sindh Spices", opening_stock: 25 };
    expect(text(await callTool(staff.token, "add_product", args))).toContain("Forbidden (403)");
    const added = await callTool(manager.token, "add_product", args);
    expect(added.result!.isError, text(added)).toBeFalsy();
    expect(await product("CHILLI-200")).toMatchObject({ on_hand: 25, status: "low" });
    expect((await callTool(manager.token, "add_product", args)).result!.isError).toBe(true); // same SKU twice
    expect((await callTool(manager.token, "add_product", { ...args, sku: "X-1", name: "Ghost", supplier: "No Such Supplier" })).result!.isError).toBe(true);
  });

  it("the dashboard adds it all up", async () => {
    const k = content(await callTool(manager.token, "show_inventory_dashboard", {}));
    expect(k).toMatchObject({ products: 13, currency: "USD" });
    expect(k.stock_value as number).toBeGreaterThan(0);
    expect(k.open_orders as number).toBeGreaterThanOrEqual(2);
  });
});

describe("7. costs are for managers only", () => {
  // In the client's business, staff work from the delivery note (products and quantities), never the supplier's
  // invoice. So every money field is null for staff, and no amount appears in the text the model reads.
  const AMOUNT = /\d[\d,]*(\.\d+)? USD/;

  it("staff see stock, orders, suggestions and the dashboard without a single cost or total", async () => {
    const products = content(await callTool(staff.token, "list_products", { page_size: 50 }));
    expect((products.products as Record<string, unknown>[]).length).toBeGreaterThan(0);
    for (const p of products.products as Record<string, unknown>[]) expect(p).toMatchObject({ unit_cost: null, stock_value: null });

    const orders = await callTool(staff.token, "list_purchase_orders", { status: "all" });
    for (const o of content(orders).orders as Record<string, unknown>[]) expect(o.total).toBeNull();
    expect(text(orders)).not.toMatch(AMOUNT);

    const card = await callTool(staff.token, "show_purchase_order", { po_no: "PO-1003" });
    const po = content(card).order as { total: unknown; lines: Record<string, unknown>[] };
    expect(po.total).toBeNull();
    for (const l of po.lines) expect(l).toMatchObject({ unit_cost: null, line_total: null });
    expect(text(card)).not.toMatch(AMOUNT);
    expect(text(card)).toContain("managers only");

    const dash = await callTool(staff.token, "show_inventory_dashboard", {});
    expect(content(dash)).toMatchObject({ stock_value: null, open_order_value: null, received_last_30_days: null });
    expect(text(dash)).not.toMatch(AMOUNT);

    const form = content(await callTool(staff.token, "open_reorder_form", {}));
    for (const p of form.products as Record<string, unknown>[]) expect(p.unit_cost).toBeNull();
  });

  it("staff's suggestions and draft carry quantities but no money", async () => {
    const sugg = await callTool(staff.token, "suggest_reorders", {});
    expect((content(sugg).suggestions as unknown[]).length).toBeGreaterThan(0); // the sample company has low stock
    for (const s of content(sugg).suggestions as { total: unknown; lines: Record<string, unknown>[] }[]) {
      expect(s.total).toBeNull();
      for (const l of s.lines) expect(l).toMatchObject({ unit_cost: null, line_total: null });
    }
    expect(text(sugg)).not.toMatch(/total \d/);

    await callTool(staff.token, "clear_po_draft", {});
    const draft = await callTool(staff.token, "add_to_po_draft", { supplier: "Punjab Grain Traders", items: [{ product: "RICE-5", quantity: 10 }] });
    expect(draft.result!.isError, text(draft)).toBeFalsy();
    expect(content(draft)).toMatchObject({ estimated_total: null });
    expect((content(draft).lines as Record<string, unknown>[])[0]).toMatchObject({ product: "Basmati Rice 5kg", quantity: 10, unit_cost: null, line_estimate: null });
    expect(text(draft)).not.toMatch(AMOUNT);
    await callTool(staff.token, "clear_po_draft", {});
  });

  it("the approval limit still uses the real total when staff order, and the manager sees every figure", async () => {
    const created = await callTool(staff.token, "create_purchase_order", { supplier: "Punjab Grain Traders", items: [{ product: "RICE-5", quantity: 1 }] });
    expect(created.result!.isError, text(created)).toBeFalsy();
    const po = content(created).order as Order;
    expect(po.total).toBeNull();
    const seen = await order(po.po_no); // the manager's view of the same order
    expect(seen.total).toBe(9.5);

    const products = content(await callTool(manager.token, "list_products", { search: "RICE-5" }));
    expect((products.products as Record<string, unknown>[])[0]).toMatchObject({ unit_cost: 9.5 });
    expect(text(await callTool(manager.token, "show_purchase_order", { po_no: po.po_no }))).toMatch(AMOUNT);
  });
});
