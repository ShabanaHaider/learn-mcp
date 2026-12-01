// Tests for the sales tools, against a real Postgres (your Neon dev branch, see vitest.config.ts).
// Two companies connect: Hassan Wholesale's admin, whose company gets the sample data, and Sara,
// whose brand-new company has none. Every answer must come from the caller's company only.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { callTool, connectAs, type Connected, type RpcReply } from "./oauth";

type Row = Record<string, string | number | null>;

// The company inside an access token (the same claim the server reads).
function orgOf(token: string): string {
  const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, string>;
  return payload["https://stockroom.example/org_id"];
}

// Runs SQL directly against the test database, for setting up and cleaning up.
async function sql(statements: string[], orgId: string): Promise<void> {
  const db = new Client({ connectionString: env.DATABASE_URL });
  db.on("error", () => undefined); // the socket closing after end() is expected
  await db.connect();
  try {
    for (const statement of statements) await db.query(statement, [orgId]);
  } finally {
    await db.end();
  }
}

const SEED = env.TEST_SEED_SQL.split(/;\s*(?:\r?\n|$)/)
  .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
  .filter(Boolean);
const CLEAN_UP = ["order_items", "orders", "products", "customers", "categories"].map(
  (table) => `DELETE FROM ${table} WHERE org_id = $1`,
);

const rows = (reply: RpcReply) => reply.result!.structuredContent?.rows as Row[];

let hassan: Connected;
let sara: Connected;
beforeAll(async () => {
  hassan = await connectAs("Mr. Hassan", "hassan@hassan-wholesale.example");
  sara = await connectAs("Sara", "sara@lahore-traders.example");
  await sql(SEED, orgOf(hassan.token));
});
afterAll(async () => {
  await sql(CLEAN_UP, orgOf(hassan.token));
});

describe("describe_schema", () => {
  it("describes the five 3NF tables, with the company in every primary key", async () => {
    const reply = await callTool(hassan.token, "describe_schema", {});
    expect(reply.result!.isError).toBeFalsy();
    const tables = reply.result!.structuredContent?.tables as {
      name: string;
      yourRows: number;
      constraints: { kind: string; definition: string }[];
    }[];
    expect(tables.map((t) => t.name)).toEqual(["categories", "customers", "products", "orders", "order_items"]);
    for (const table of tables) {
      const pk = table.constraints.find((c) => c.kind === "primary key")!;
      expect(pk.definition).toMatch(/^PRIMARY KEY \(org_id, /);
    }
    // Every foreign key includes the company, so no row can point at another company's row.
    const fks = tables.flatMap((t) => t.constraints.filter((c) => c.kind === "foreign key"));
    expect(fks.length).toBe(4); // products->categories, orders->customers, order_items->orders and ->products
    for (const fk of fks) expect(fk.definition).toMatch(/^FOREIGN KEY \(org_id, /);
    expect(tables.find((t) => t.name === "orders")!.yourRows).toBe(158);
  });
});

describe("answer_business_question", () => {
  it("gives the year's sales summary", async () => {
    const [summary] = rows(await callTool(hassan.token, "answer_business_question", { question: "sales_summary" }));
    expect(summary).toMatchObject({ orders: 158, customers: 9, revenue_pkr: 3300060, first_order: "2025-12-01" });
  });

  it("respects the limit and the period", async () => {
    const top = rows(await callTool(hassan.token, "answer_business_question", { question: "top_products", limit: 3 }));
    expect(top).toHaveLength(3);
    expect(Number(top[0].revenue_pkr)).toBeGreaterThanOrEqual(Number(top[1].revenue_pkr));

    const november = rows(
      await callTool(hassan.token, "answer_business_question", {
        question: "monthly_revenue",
        start_date: "2026-11-01",
        end_date: "2026-11-30",
      }),
    );
    expect(november.map((r) => r.month)).toEqual(["2026-11"]);
  });

  it("finds what the flat spreadsheet couldn't hold: an unsold product and a customer with no orders", async () => {
    const unsold = rows(await callTool(hassan.token, "answer_business_question", { question: "unsold_products" }));
    expect(unsold).toEqual([expect.objectContaining({ product: "Green Tea 100g", last_sold_ever: null })]);

    const inactive = rows(
      await callTool(hassan.token, "answer_business_question", { question: "inactive_customers", end_date: "2026-11-30" }),
    );
    expect(inactive.map((r) => r.customer)).toEqual(["Gujranwala General Store", "Quetta Grocers"]);
  });

  it("keeps the price each sale paid (the copy on purpose)", async () => {
    const changes = rows(await callTool(hassan.token, "answer_business_question", { question: "price_changes" }));
    const rice = changes.find((r) => r.product === "Basmati Rice 5kg")!;
    expect(rice).toMatchObject({ list_price_now_pkr: 1990, lowest_price_paid_pkr: 1850, highest_price_paid_pkr: 1990 });
  });

  it("refuses anything that isn't one of the named questions, and backwards dates", async () => {
    const injected = await callTool(hassan.token, "answer_business_question", { question: "SELECT * FROM customers" });
    expect(injected.result!.isError).toBe(true);
    const badDate = await callTool(hassan.token, "answer_business_question", { question: "monthly_revenue", start_date: "Nov 2026" });
    expect(badDate.result!.isError).toBe(true);
    const backwards = await callTool(hassan.token, "answer_business_question", {
      question: "monthly_revenue",
      start_date: "2026-11-30",
      end_date: "2026-11-01",
    });
    expect(backwards.result!.isError).toBe(true);
  });
});

describe("compare_designs", () => {
  it("shows Hassan Wholesale's two cities in the spreadsheet and one in the customers table", async () => {
    const reply = await callTool(hassan.token, "compare_designs", { question: "customer_cities" });
    const { flat, normalized } = reply.result!.structuredContent as { flat: Row[]; normalized: Row[] };
    const flatHassan = flat.find((r) => r.email === "orders@hassan-wholesale.example")!;
    expect(flatHassan.cities_seen).toBe("Hyderabad / Karachi");
    expect(normalized.find((r) => r.email === "orders@hassan-wholesale.example")!.city).toBe("Hyderabad");
  });

  it("shows that the flat total misses the rows with several products in one cell", async () => {
    const reply = await callTool(hassan.token, "compare_designs", { question: "revenue_by_customer" });
    const differences = reply.result!.structuredContent?.differences as string[];
    expect(differences[0]).toContain("6 row(s) hold several products");
    expect(differences[2]).toContain("3,300,060 PKR");
  });
});

describe("tenant isolation", () => {
  it("a company with no data sees none of another company's sales", async () => {
    const summary = await callTool(sara.token, "answer_business_question", { question: "best_customers" });
    expect(rows(summary)).toEqual([]);
    expect(summary.result!.content![0].text).toContain("no sales data yet");

    const schema = await callTool(sara.token, "describe_schema", {});
    const tables = schema.result!.structuredContent?.tables as { yourRows: number }[];
    expect(tables.every((t) => t.yourRows === 0)).toBe(true);

    const compared = await callTool(sara.token, "compare_designs", { question: "customer_cities" });
    expect((compared.result!.structuredContent as { normalized: Row[] }).normalized).toEqual([]);
  });

  it("no tool accepts a company or user ID", async () => {
    const reply = await callTool(sara.token, "answer_business_question", { question: "sales_summary", org_id: orgOf(hassan.token) });
    // Unknown fields are ignored, so Sara still only sees her own (empty) company.
    expect(rows(reply)[0]).toMatchObject({ orders: 0, revenue_pkr: 0 });
  });
});
