// Step 06's production data tools: the SQL and logic behind list_orders, get_sales_summary and
// create_order. Like sales.ts, every query filters on org_id = $1 (lock 1), and the tools run
// them inside forTenant() so row-level security applies too (lock 2).
//
// The SQL text is exported so test/data-matrix.test.ts can run each query with row-level
// security switched off and prove lock 1 holds on its own.
import type { Client } from "pg";
import { query, type Row } from "./db";
import { IN_PERIOD, ORDER_LINES, QUESTIONS, REVENUE } from "./sales";

// ---------------------------------------------------------------------------
// list_orders: one page of orders, newest first, with filters and a cursor.
// ---------------------------------------------------------------------------

// The filters shared by the page query and the totals query.
//   $1 company  $2 first day  $3 last day  $4 customer pattern  $5 product pattern
const ORDER_FILTERS = `
  o.org_id = $1
  AND ${IN_PERIOD}
  AND ($4::text IS NULL OR EXISTS (
        SELECT 1 FROM customers AS cu
         WHERE cu.org_id = o.org_id AND cu.customer_id = o.customer_id
           AND (cu.name ILIKE $4 OR cu.email ILIKE $4)))
  AND ($5::text IS NULL OR EXISTS (
        SELECT 1 FROM order_items AS fi
          JOIN products AS fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
         WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id AND fp.name ILIKE $5))`;

// Keyset ("cursor") pagination: instead of "skip 40 rows" (OFFSET, which gets slower and can
// skip or repeat rows when new orders arrive), each page starts right after the last order of
// the previous page, by (order_date, order_id). $6 and $7 are that last order; $8 the page size.
// We fetch one extra row to know whether there is a next page.
export const LIST_ORDERS_SQL = `
  WITH page AS (
    SELECT o.org_id, o.order_id, o.order_no, o.order_date, o.customer_id
    FROM orders AS o
    WHERE ${ORDER_FILTERS}
      AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
    ORDER BY o.order_date DESC, o.order_id DESC
    LIMIT $8
  )
  SELECT pg.order_no,
         pg.order_date::text                                    AS order_date,
         cu.name                                                AS customer,
         cu.city                                                AS city,
         string_agg(p.name || ' x' || i.quantity, ', ' ORDER BY p.name) AS items,
         sum(i.quantity)::int                                   AS units,
         ${REVENUE}                                             AS total_pkr,
         pg.order_id                                            AS order_id
  FROM page AS pg
  JOIN customers   AS cu ON cu.org_id = pg.org_id AND cu.customer_id = pg.customer_id
  JOIN order_items AS i  ON i.org_id = pg.org_id AND i.order_id = pg.order_id
  JOIN products    AS p  ON p.org_id = i.org_id AND p.product_id = i.product_id
  WHERE pg.org_id = $1
  GROUP BY pg.order_id, pg.order_no, pg.order_date, cu.name, cu.city
  ORDER BY pg.order_date DESC, pg.order_id DESC`;

// How many orders match the filters in total, and what they add up to (not just this page).
export const LIST_ORDERS_TOTALS_SQL = `
  SELECT count(DISTINCT o.order_id)::int         AS matching_orders,
         coalesce(${REVENUE}, 0)                 AS matching_total_pkr
  ${ORDER_LINES}
  WHERE ${ORDER_FILTERS}`;

export interface OrderFilters {
  orgId: string;
  startDate: string | null;
  endDate: string | null;
  customer: string | null;
  product: string | null;
}

// The cursor is the last order of a page, packed into an opaque string the model just passes
// back. It says nothing about the company: the company always comes from the token.
interface Cursor {
  d: string; // order_date, YYYY-MM-DD
  i: number; // order_id
}

export function encodeCursor(c: Cursor): string {
  return btoa(JSON.stringify(c)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Returns null for anything that isn't a cursor we made, so a damaged cursor becomes a clear error.
export function decodeCursor(text: string): Cursor | null {
  try {
    const parsed: unknown = JSON.parse(atob(text.replace(/-/g, "+").replace(/_/g, "/")));
    if (typeof parsed !== "object" || parsed === null) return null;
    const { d, i } = parsed as Record<string, unknown>;
    if (typeof d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
    if (typeof i !== "number" || !Number.isInteger(i) || i < 1) return null;
    return { d, i };
  } catch {
    return null;
  }
}

// Turns what the person typed into a safe "contains" pattern for ILIKE. % and _ are wildcards
// in ILIKE, so they are escaped and match only themselves.
function containsPattern(text: string | null): string | null {
  if (!text) return null;
  return `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

export interface OrderPage {
  orders: Row[];
  next_cursor: string | null;
  matching_orders: number;
  matching_total_pkr: number;
}

export async function listOrders(db: Client, f: OrderFilters, pageSize: number, cursor: Cursor | null): Promise<OrderPage> {
  const filterParams = [f.orgId, f.startDate, f.endDate, containsPattern(f.customer), containsPattern(f.product)];
  const rows = await query(db, LIST_ORDERS_SQL, [...filterParams, cursor?.d ?? null, cursor?.i ?? null, pageSize + 1]);
  const [totals] = await query(db, LIST_ORDERS_TOTALS_SQL, filterParams);
  const hasMore = rows.length > pageSize;
  const page = rows.slice(0, pageSize);
  const last = page.at(-1);
  return {
    // order_id is our internal number: it goes into the cursor, not to the model.
    orders: page.map(({ order_id: _internal, ...order }) => order),
    next_cursor: hasMore && last ? encodeCursor({ d: String(last.order_date), i: Number(last.order_id) }) : null,
    matching_orders: Number(totals?.matching_orders ?? 0),
    matching_total_pkr: Number(totals?.matching_total_pkr ?? 0),
  };
}

// ---------------------------------------------------------------------------
// get_sales_summary: totals grouped by month, product, customer or category.
// ---------------------------------------------------------------------------
//   $1 company  $2 first day  $3 last day  $4 how many groups
export const SUMMARY_SQL = {
  month: `
    SELECT to_char(o.order_date, 'YYYY-MM') AS label,
           count(DISTINCT o.order_id)::int  AS orders,
           sum(i.quantity)::int             AS units,
           ${REVENUE}                       AS revenue_pkr
    ${ORDER_LINES}
    WHERE o.org_id = $1 AND ${IN_PERIOD}
    GROUP BY 1
    ORDER BY 1 DESC
    LIMIT $4`,
  product: `
    SELECT p.name                          AS label,
           count(DISTINCT o.order_id)::int AS orders,
           sum(i.quantity)::int            AS units,
           ${REVENUE}                      AS revenue_pkr
    ${ORDER_LINES}
    JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
    WHERE o.org_id = $1 AND ${IN_PERIOD}
    GROUP BY p.product_id, p.name
    ORDER BY revenue_pkr DESC, label
    LIMIT $4`,
  customer: `
    SELECT cu.name                         AS label,
           count(DISTINCT o.order_id)::int AS orders,
           sum(i.quantity)::int            AS units,
           ${REVENUE}                      AS revenue_pkr
    ${ORDER_LINES}
    JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    WHERE o.org_id = $1 AND ${IN_PERIOD}
    GROUP BY cu.customer_id, cu.name
    ORDER BY revenue_pkr DESC, label
    LIMIT $4`,
  category: `
    SELECT c.name                          AS label,
           count(DISTINCT o.order_id)::int AS orders,
           sum(i.quantity)::int            AS units,
           ${REVENUE}                      AS revenue_pkr
    ${ORDER_LINES}
    JOIN products   AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
    JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE o.org_id = $1 AND ${IN_PERIOD}
    GROUP BY c.category_id, c.name
    ORDER BY revenue_pkr DESC, label
    LIMIT $4`,
} as const;

export type SummaryGroup = keyof typeof SUMMARY_SQL;
export const SUMMARY_GROUPS = Object.keys(SUMMARY_SQL) as [SummaryGroup, ...SummaryGroup[]];

// The groups plus the grand total for the whole period, so the model can say "the top 5
// products are 62% of revenue" without fetching everything. The grand total reuses the
// sales_summary question of answer_business_question.
export async function salesSummary(
  db: Client,
  groupBy: SummaryGroup,
  f: { orgId: string; startDate: string | null; endDate: string | null; limit: number },
): Promise<{ groups: Row[]; total: Row }> {
  const groups = await query(db, SUMMARY_SQL[groupBy], [f.orgId, f.startDate, f.endDate, f.limit]);
  const [total] = await query(db, QUESTIONS.sales_summary.sql, [f.orgId, f.startDate, f.endDate]);
  return { groups, total: total ?? {} };
}

// ---------------------------------------------------------------------------
// create_order: one order and its lines, all or nothing.
// ---------------------------------------------------------------------------

// A problem the caller can fix (unknown customer, unknown product...). The tool turns it into
// a clear, recoverable error; any other error is a server problem.
export class OrderInputError extends Error {}

// Lookups, all within the caller's company. A customer or product of ANOTHER company is
// simply not found, with exactly the same message as one that doesn't exist anywhere: the
// answer never reveals that another company has it (book lesson 19.10).
export const FIND_CUSTOMER_SQL = `
  SELECT customer_id, name, email, city FROM customers
  WHERE org_id = $1 AND (email = lower($2) OR lower(name) = lower($2))`;
export const FIND_PRODUCTS_SQL = `
  SELECT product_id, name, list_price::float8 AS list_price FROM products
  WHERE org_id = $1 AND lower(name) = ANY ($2::text[])`;
export const SOME_CUSTOMER_NAMES_SQL = `SELECT name FROM customers WHERE org_id = $1 ORDER BY name LIMIT 15`;
export const SOME_PRODUCT_NAMES_SQL = `SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 20`;

// The next invoice number for this company: SO-1159 after SO-1158. Orders that don't follow
// the SO-<number> pattern are ignored.
export const NEXT_ORDER_NO_SQL = `
  SELECT 'SO-' || (coalesce(max(substring(order_no FROM '^SO-(\\d+)$')::int), 1000) + 1) AS order_no
  FROM orders WHERE org_id = $1`;

// $5 is the draft the order came from (step 11's submit_draft), or NULL for create_order.
export const INSERT_ORDER_SQL = `
  INSERT INTO orders (org_id, order_no, customer_id, order_date, source_draft_id)
  VALUES ($1, $2, $3, coalesce($4::date, current_date), $5::uuid)
  RETURNING order_id, order_no, order_date::text AS order_date`;

// Step 11: an order already made from this draft, in this company (migration 0010). Used by
// submit_draft so a retried submit returns the existing order instead of creating a second one.
export const ORDER_FROM_DRAFT_SQL = `
  SELECT o.order_id, o.order_no, o.order_date::text AS order_date,
         cu.name AS customer_name, cu.email AS customer_email, cu.city AS customer_city
  FROM orders AS o
  JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  WHERE o.org_id = $1 AND o.source_draft_id = $2::uuid`;
export const ORDER_LINES_SQL = `
  SELECT p.name AS product, i.quantity, i.unit_price::float8 AS unit_price
  FROM order_items AS i
  JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
  WHERE i.org_id = $1 AND i.order_id = $2
  ORDER BY p.name`;

// unit_price is copied from the product's list_price BY THE DATABASE, inside the same
// transaction, so the price on the invoice is the catalog price at this moment, not a number
// the model typed (the copy on purpose from step 05).
export const INSERT_ITEMS_SQL = `
  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT $1, $2, p.product_id, x.quantity, p.list_price
  FROM unnest($3::int[], $4::int[]) AS x(product_id, quantity)
  JOIN products AS p ON p.org_id = $1 AND p.product_id = x.product_id
  RETURNING product_id, quantity, unit_price::float8 AS unit_price`;

export interface NewOrder {
  customer: string; // email or exact name
  orderDate: string | null;
  items: { product: string; quantity: number }[];
}

export interface CreatedOrder {
  order_no: string;
  order_date: string;
  customer: { name: string; email: string; city: string };
  lines: { product: string; quantity: number; unit_price_pkr: number; line_total_pkr: number }[];
  total_pkr: number;
}

const cents = (n: number) => Math.round(n * 100) / 100;

// Must run inside forTenant(..., { write: true }): if anything below throws, the transaction
// rolls back and no half-made order is left behind.
// draftId (step 11) is set only by submit_draft: it is stored with the order (migration 0010).
export async function createOrder(db: Client, orgId: string, input: NewOrder, draftId: string | null = null): Promise<CreatedOrder> {
  // Two people creating an order for the same company at the same moment would both compute
  // the same next number. This lock (released at COMMIT) makes them take turns, per company.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('stockroom-order-no:' || $1, 0))", [orgId]);
  return insertOrder(db, orgId, input, draftId);
}

// Step 11, submit_draft: create the order for a draft, ONCE. If an order from this draft already
// exists in the company (the earlier submit saved it, but the draft wasn't cleared), return that
// order instead, with alreadySubmitted: true. The check runs after the same per-company lock as
// createOrder, so two submits of one draft take turns and the second one finds the first's order.
// Must run inside forTenant(..., { write: true }).
export async function submitDraftOrder(
  db: Client,
  orgId: string,
  input: NewOrder,
  draftId: string,
): Promise<{ order: CreatedOrder; alreadySubmitted: boolean }> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('stockroom-order-no:' || $1, 0))", [orgId]);
  const [existing] = await query(db, ORDER_FROM_DRAFT_SQL, [orgId, draftId]);
  if (existing) {
    const rows = await query(db, ORDER_LINES_SQL, [orgId, existing.order_id]);
    const lines = rows.map((r) => {
      const unitPrice = Number(r.unit_price);
      return { product: String(r.product), quantity: Number(r.quantity), unit_price_pkr: unitPrice, line_total_pkr: cents(unitPrice * Number(r.quantity)) };
    });
    const order: CreatedOrder = {
      order_no: String(existing.order_no),
      order_date: String(existing.order_date),
      customer: { name: String(existing.customer_name), email: String(existing.customer_email), city: String(existing.customer_city) },
      lines,
      total_pkr: cents(lines.reduce((sum, l) => sum + l.line_total_pkr, 0)),
    };
    return { order, alreadySubmitted: true };
  }
  return { order: await insertOrder(db, orgId, input, draftId), alreadySubmitted: false };
}

// The checks and inserts shared by createOrder and submitDraftOrder. The caller holds the lock.
async function insertOrder(db: Client, orgId: string, input: NewOrder, draftId: string | null): Promise<CreatedOrder> {
  const customers = await query(db, FIND_CUSTOMER_SQL, [orgId, input.customer.trim()]);
  if (customers.length !== 1) {
    const names = (await query(db, SOME_CUSTOMER_NAMES_SQL, [orgId])).map((r) => r.name).join(", ");
    throw new OrderInputError(
      customers.length === 0
        ? `No customer called "${input.customer}" was found. Use the customer's email or exact name. Some of your customers: ${names || "(none yet)"}.`
        : `"${input.customer}" matches more than one customer. Use the customer's email instead.`,
    );
  }
  const customer = customers[0];

  const wanted = input.items.map((item) => item.product.trim().toLowerCase());
  const products = await query(db, FIND_PRODUCTS_SQL, [orgId, wanted]);
  const byName = new Map(products.map((p) => [String(p.name).toLowerCase(), p]));
  const missing = input.items.filter((item) => !byName.has(item.product.trim().toLowerCase())).map((item) => item.product);
  if (missing.length > 0) {
    const names = (await query(db, SOME_PRODUCT_NAMES_SQL, [orgId])).map((r) => r.name).join(", ");
    throw new OrderInputError(
      `No product called ${missing.map((m) => `"${m}"`).join(", ")} was found. Use the exact product name. Your products: ${names || "(none yet)"}.`,
    );
  }

  const [{ order_no: orderNo }] = await query(db, NEXT_ORDER_NO_SQL, [orgId]);
  const [order] = await query(db, INSERT_ORDER_SQL, [orgId, orderNo, customer.customer_id, input.orderDate, draftId]);
  const productIds = input.items.map((item) => Number(byName.get(item.product.trim().toLowerCase())!.product_id));
  const quantities = input.items.map((item) => item.quantity);
  const inserted = await query(db, INSERT_ITEMS_SQL, [orgId, order.order_id, productIds, quantities]);
  if (inserted.length !== input.items.length) throw new Error("not every order line was inserted"); // rolls back

  const lines = input.items.map((item, n) => {
    const product = byName.get(item.product.trim().toLowerCase())!;
    const line = inserted.find((r) => r.product_id === productIds[n])!;
    const unitPrice = Number(line.unit_price);
    return { product: String(product.name), quantity: item.quantity, unit_price_pkr: unitPrice, line_total_pkr: cents(unitPrice * item.quantity) };
  });
  return {
    order_no: String(order.order_no),
    order_date: String(order.order_date),
    customer: { name: String(customer.name), email: String(customer.email), city: String(customer.city) },
    lines,
    total_pkr: cents(lines.reduce((sum, l) => sum + l.line_total_pkr, 0)),
  };
}

// ---------------------------------------------------------------------------
// Step 09, open_order_form: the choices the order form offers, from the caller's company only.
// ---------------------------------------------------------------------------
// The form lists at most FORM_LIMIT customers and products, so the result stays small for the
// chat app (book: payload budgeting). We fetch one more to know whether there are more.
export const FORM_LIMIT = 100;
export const FORM_CUSTOMERS_SQL = `
  SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY name LIMIT $2`;
export const FORM_PRODUCTS_SQL = `
  SELECT p.name, c.name AS category, p.list_price::float8 AS list_price_pkr
  FROM products AS p
  JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = $1
  ORDER BY p.name
  LIMIT $2`;

export interface FormOptions {
  customers: { name: string; email: string; city: string }[];
  products: { name: string; category: string; list_price_pkr: number }[];
  more_customers: boolean;
  more_products: boolean;
}

export async function orderFormOptions(db: Client, orgId: string): Promise<FormOptions> {
  const customers = await query(db, FORM_CUSTOMERS_SQL, [orgId, FORM_LIMIT + 1]);
  const products = await query(db, FORM_PRODUCTS_SQL, [orgId, FORM_LIMIT + 1]);
  return {
    customers: customers.slice(0, FORM_LIMIT).map((c) => ({ name: String(c.name), email: String(c.email), city: String(c.city) })),
    products: products
      .slice(0, FORM_LIMIT)
      .map((p) => ({ name: String(p.name), category: String(p.category), list_price_pkr: Number(p.list_price_pkr) })),
    more_customers: customers.length > FORM_LIMIT,
    more_products: products.length > FORM_LIMIT,
  };
}

// ---------------------------------------------------------------------------
// Step 11, the draft order tools: check names while the draft is built, and price it for view_draft.
// ---------------------------------------------------------------------------

// Checks a customer and products against the caller's company, the same way createOrder does,
// and returns their names exactly as the catalogue spells them. So a draft only ever holds names
// that existed when they were added, and a mistake is caught on the message where it was made,
// not at the end. Read-only: run it inside forTenant(...) without write.
export async function checkDraftNames(
  db: Client,
  orgId: string,
  customer: string | null,
  products: string[],
): Promise<{ customer: string | null; products: Map<string, string> }> {
  let customerName: string | null = null;
  if (customer) {
    const customers = await query(db, FIND_CUSTOMER_SQL, [orgId, customer.trim()]);
    if (customers.length !== 1) {
      const names = (await query(db, SOME_CUSTOMER_NAMES_SQL, [orgId])).map((r) => r.name).join(", ");
      throw new OrderInputError(
        customers.length === 0
          ? `No customer called "${customer}" was found. Use the customer's email or exact name. Some of your customers: ${names || "(none yet)"}.`
          : `"${customer}" matches more than one customer. Use the customer's email instead.`,
      );
    }
    customerName = String(customers[0].name);
  }
  const canonical = new Map<string, string>(); // lower-case as typed -> catalogue name
  if (products.length > 0) {
    const wanted = products.map((p) => p.trim().toLowerCase());
    const found = await query(db, FIND_PRODUCTS_SQL, [orgId, wanted]);
    for (const p of found) canonical.set(String(p.name).toLowerCase(), String(p.name));
    const missing = products.filter((p) => !canonical.has(p.trim().toLowerCase()));
    if (missing.length > 0) {
      const names = (await query(db, SOME_PRODUCT_NAMES_SQL, [orgId])).map((r) => r.name).join(", ");
      throw new OrderInputError(
        `No product called ${missing.map((m) => `"${m}"`).join(", ")} was found. Use the exact product name. Your products: ${names || "(none yet)"}.`,
      );
    }
  }
  return { customer: customerName, products: canonical };
}

// Today's list price of each product in a draft (for view_draft's estimate). A product that was
// removed from the catalogue since it was added is simply missing from the map.
export async function listPrices(db: Client, orgId: string, products: string[]): Promise<Map<string, number>> {
  if (products.length === 0) return new Map();
  const rows = await query(db, FIND_PRODUCTS_SQL, [orgId, products.map((p) => p.toLowerCase())]);
  return new Map(rows.map((r) => [String(r.name).toLowerCase(), Number(r.list_price)]));
}
