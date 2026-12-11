// Tests for step 06's new tools: list_orders (filters and cursor pages), get_sales_summary and
// create_order (validated, all or nothing). Hassan Wholesale's company gets the sample data.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callMethod, callTool, connectAs, type Connected, type RpcReply } from "./oauth";
import { asOwner, deleteCompany, orgOf, seedCompany } from "./db";

type Row = Record<string, string | number | null>;
interface Page {
  orders: Row[];
  next_cursor: string | null;
  matching_orders: number;
  matching_total_pkr: number;
}

const content = (reply: RpcReply) => reply.result!.structuredContent as unknown;
const text = (reply: RpcReply) => reply.result!.content![0].text;

let hassan: Connected;
let orgId: string;
beforeAll(async () => {
  hassan = await connectAs("Mr. Hassan", "hassan@hassan-wholesale.example");
  orgId = orgOf(hassan.token);
  await seedCompany(orgId);
});
afterAll(async () => {
  await deleteCompany(orgId);
});

async function orderCount(): Promise<number> {
  return asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n);
}

describe("list_orders", () => {
  it("pages through all 158 orders, newest first, without repeating or skipping any", async () => {
    const seen: string[] = [];
    const dates: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const reply = await callTool(hassan.token, "list_orders", { page_size: 50, ...(cursor ? { cursor } : {}) });
      expect(reply.result!.isError).toBeFalsy();
      const page = content(reply) as Page;
      expect(page.matching_orders).toBe(158);
      seen.push(...page.orders.map((o) => String(o.order_no)));
      dates.push(...page.orders.map((o) => String(o.order_date)));
      cursor = page.next_cursor ?? undefined;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(4); // 50 + 50 + 50 + 8
    expect(seen).toHaveLength(158);
    expect(new Set(seen).size).toBe(158);
    expect(dates).toEqual([...dates].sort().reverse());
  });

  it("keeps each page small and says what the whole selection is worth", async () => {
    const page = content(await callTool(hassan.token, "list_orders", {})) as Page;
    expect(page.orders).toHaveLength(10);
    expect(page.matching_total_pkr).toBe(3300060);
    expect(page.orders[0]).not.toHaveProperty("order_id"); // internal numbers stay inside the cursor
  });

  it("filters by customer, product and dates", async () => {
    const byCustomer = content(await callTool(hassan.token, "list_orders", { customer: "hassan", page_size: 50 })) as Page;
    expect(byCustomer.matching_orders).toBeGreaterThan(0);
    expect(byCustomer.orders.every((o) => o.customer === "Hassan Wholesale")).toBe(true);

    const byProduct = content(await callTool(hassan.token, "list_orders", { product: "basmati", page_size: 50 })) as Page;
    expect(byProduct.matching_orders).toBeGreaterThan(0);
    expect(byProduct.orders.every((o) => String(o.items).includes("Basmati"))).toBe(true);

    const november = content(
      await callTool(hassan.token, "list_orders", { start_date: "2026-11-01", end_date: "2026-11-30", page_size: 50 }),
    ) as Page;
    expect(november.orders.every((o) => String(o.order_date).startsWith("2026-11"))).toBe(true);

    // % is a wildcard in SQL's ILIKE; here it must only match a real "%" (and there is none).
    const wildcard = content(await callTool(hassan.token, "list_orders", { customer: "%" })) as Page;
    expect(wildcard.matching_orders).toBe(0);
  });

  it("refuses a damaged cursor and backwards dates with errors the model can act on", async () => {
    const bad = await callTool(hassan.token, "list_orders", { cursor: "not-a-cursor" });
    expect(bad.result!.isError).toBe(true);
    expect(text(bad)).toContain("without a cursor");
    const backwards = await callTool(hassan.token, "list_orders", { start_date: "2026-11-30", end_date: "2026-11-01" });
    expect(backwards.result!.isError).toBe(true);
  });
});

describe("get_sales_summary", () => {
  it("totals by month, with the grand total for the whole period", async () => {
    const reply = await callTool(hassan.token, "get_sales_summary", { group_by: "month", limit: 36 });
    const { groups, total } = content(reply) as { groups: Row[]; total: Row };
    expect(groups).toHaveLength(12); // December 2025 to November 2026
    expect(groups[0].label).toBe("2026-11"); // newest first
    const sum = groups.reduce((s, g) => s + Number(g.revenue_pkr), 0);
    expect(Math.round(sum)).toBe(3300060);
    expect(total).toMatchObject({ orders: 158, revenue_pkr: 3300060 });
  });

  it("ranks products, customers and categories by revenue, up to the limit", async () => {
    for (const group_by of ["product", "customer", "category"]) {
      const { groups } = content(await callTool(hassan.token, "get_sales_summary", { group_by, limit: 3 })) as { groups: Row[] };
      expect(groups.length, group_by).toBeLessThanOrEqual(3);
      expect(Number(groups[0].revenue_pkr)).toBeGreaterThanOrEqual(Number(groups[1].revenue_pkr));
    }
  });

  it("respects the period", async () => {
    const { groups, total } = content(
      await callTool(hassan.token, "get_sales_summary", { group_by: "month", start_date: "2026-11-01", end_date: "2026-11-30" }),
    ) as { groups: Row[]; total: Row };
    expect(groups.map((g) => g.label)).toEqual(["2026-11"]);
    expect(total.revenue_pkr).toBe(groups[0].revenue_pkr);
  });
});

describe("create_order", () => {
  it("refuses bad input and saves nothing", async () => {
    const before = await orderCount();
    const attempts = [
      // unknown product, next to a real one: the real line must not be saved on its own
      { customer: "Hassan Wholesale", items: [{ product: "Basmati Rice 5kg", quantity: 2 }, { product: "Gold Bar", quantity: 1 }] },
      { customer: "Nobody Traders", items: [{ product: "Basmati Rice 5kg", quantity: 1 }] },
      { customer: "Hassan Wholesale", items: [] },
      { customer: "Hassan Wholesale", items: [{ product: "Basmati Rice 5kg", quantity: 0 }] },
      { customer: "Hassan Wholesale", items: [{ product: "Basmati Rice 5kg", quantity: 1 }, { product: "basmati rice 5kg", quantity: 1 }] },
      { customer: "Hassan Wholesale", items: [{ product: "Basmati Rice 5kg", quantity: 1 }], order_date: "2099-01-01" },
      { customer: "Hassan Wholesale", items: [{ product: "Basmati Rice 5kg", quantity: 1, unit_price: 1 }] }, // a price is ignored
    ];
    for (const args of attempts.slice(0, 6)) {
      const reply = await callTool(hassan.token, "create_order", args);
      expect(reply.result!.isError, JSON.stringify(args)).toBe(true);
    }
    const unknown = await callTool(hassan.token, "create_order", attempts[0]);
    expect(text(unknown)).toContain('"Gold Bar"');
    expect(text(unknown)).toContain("Basmati Rice 5kg"); // lists the real product names to choose from
    expect(text(unknown)).toContain("Nothing was saved");
    expect(await orderCount()).toBe(before);
  });

  it("creates an order and its lines together, at today's list price, with the next order number", async () => {
    const before = await orderCount();
    const reply = await callTool(hassan.token, "create_order", {
      customer: "orders@hassan-wholesale.example",
      items: [
        { product: "basmati rice 5kg", quantity: 3, unit_price: 1 }, // the typed price is ignored
        { product: "Green Tea 100g", quantity: 2 },
      ],
      order_date: "2026-12-01",
    });
    expect(reply.result!.isError, text(reply)).toBeFalsy();
    expect(content(reply)).toEqual({
      order_no: "SO-1159",
      order_date: "2026-12-01",
      customer: { name: "Hassan Wholesale", email: "orders@hassan-wholesale.example", city: "Hyderabad" },
      lines: [
        { product: "Basmati Rice 5kg", quantity: 3, unit_price_pkr: 1990, line_total_pkr: 5970 },
        { product: "Green Tea 100g", quantity: 2, unit_price_pkr: 450, line_total_pkr: 900 },
      ],
      total_pkr: 6870,
    });
    expect(await orderCount()).toBe(before + 1);

    // The new order is the first one list_orders shows, and the totals include it.
    const page = content(await callTool(hassan.token, "list_orders", { page_size: 1 })) as Page;
    expect(page.orders[0]).toMatchObject({ order_no: "SO-1159", total_pkr: 6870 });
    expect(page.matching_orders).toBe(159);

    // Green Tea had never sold; now it has.
    const unsold = await callTool(hassan.token, "answer_business_question", { question: "unsold_products" });
    expect(unsold.result!.structuredContent?.rows).toEqual([]);
  });

  it("tells the client which tools write: only create_order does", async () => {
    const reply = await callMethod(hassan.token, "tools/list", {});
    const tools = reply.result!.tools as { name: string; annotations?: Record<string, boolean> }[];
    const annotations = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(annotations.create_order).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(annotations.list_orders).toMatchObject({ readOnlyHint: true });
    expect(annotations.get_sales_summary).toMatchObject({ readOnlyHint: true });
  });
});
