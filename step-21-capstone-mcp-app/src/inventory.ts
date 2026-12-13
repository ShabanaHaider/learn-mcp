// Stockroom Inventory's business logic: every query the inventory tools run. Each function takes a
// connection that forTenant() (src/db.ts) has already opened for ONE company, with app.tenant_id set, so
// row-level security applies to every query here. Each query ALSO says WHERE org_id = $1: two locks,
// so a mistake in one is still caught by the other (book lesson 19.10).
//
// Values from a tool call only ever travel as parameters ($2, $3...), never pasted into the SQL.
// Names typed by the user are looked up IN THE CALLER'S COMPANY ONLY: another company's supplier or
// product simply "is not found" (book lesson 18.12).
//
// Accounting picture: stock on hand is never stored. It is the balance of the stock ledger
// (stock_movements), the way an account balance is the sum of its journal lines.
import type { Client } from "pg";
import type { Row } from "./db";

// A clear, recoverable problem with what the user asked for (a wrong name, an order in the wrong status).
// The tool turns it into an error the model can explain and fix.
export class InventoryInputError extends Error {}

// Stock on hand and stock already on order (submitted, approved, placed or paid: not yet received), per product.
const STOCK_CTES = `
  stock AS (
    SELECT product_id, sum(quantity)::int AS on_hand FROM stock_movements WHERE org_id = $1 GROUP BY product_id
  ),
  on_order AS (
    SELECT l.product_id, sum(l.quantity)::int AS on_order
      FROM purchase_order_lines l JOIN purchase_orders po ON po.org_id = l.org_id AND po.po_id = l.po_id
     WHERE l.org_id = $1 AND po.status IN ('submitted', 'approved', 'placed', 'paid')
     GROUP BY l.product_id
  ),
  levels AS (
    SELECT p.product_id, p.sku, p.name, p.unit, p.unit_cost::float8 AS unit_cost, p.reorder_point, p.reorder_qty,
           s.name AS supplier, coalesce(st.on_hand, 0) AS on_hand, coalesce(oo.on_order, 0) AS on_order,
           CASE WHEN coalesce(st.on_hand, 0) <= 0 THEN 'out'
                WHEN coalesce(st.on_hand, 0) <= p.reorder_point THEN 'low'
                ELSE 'ok' END AS status
      FROM products p
      JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
      LEFT JOIN stock st ON st.product_id = p.product_id
      LEFT JOIN on_order oo ON oo.product_id = p.product_id
     WHERE p.org_id = $1
  )`;

const round2 = (n: number) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------------------
// Products and stock levels
// ---------------------------------------------------------------------------

export const STOCK_FILTERS = ["all", "low_or_out", "out"] as const;
export type StockFilter = (typeof STOCK_FILTERS)[number];

export interface ProductLevel {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  on_order: number;
  reorder_point: number;
  reorder_qty: number;
  status: "ok" | "low" | "out";
  supplier: string;
  unit_cost: number;
  stock_value: number;
}

export interface ProductPage {
  products: ProductLevel[];
  matching_products: number;
  low_count: number;
  out_count: number;
  next_cursor: string | null;
}

// A cursor is the offset of the next page, as "o:<n>". Not secret: it only says where to continue.
export function decodeCursor(cursor: string): number | null {
  const m = /^o:(\d{1,6})$/.exec(cursor);
  return m ? Number(m[1]) : null;
}

export async function listProducts(
  db: Client,
  orgId: string,
  filters: { search: string | null; filter: StockFilter; supplier: string | null },
  pageSize: number,
  offset: number,
): Promise<ProductPage> {
  const where = `
    WHERE ($2::text IS NULL OR name ILIKE '%' || $2 || '%' OR sku ILIKE '%' || $2 || '%')
      AND ($3::text = 'all' OR ($3 = 'out' AND status = 'out') OR ($3 = 'low_or_out' AND status IN ('low', 'out')))
      AND ($4::text IS NULL OR supplier ILIKE '%' || $4 || '%')`;
  const params = [orgId, filters.search, filters.filter, filters.supplier];
  const { rows } = await db.query<Omit<ProductLevel, "stock_value">>(
    `WITH ${STOCK_CTES}
     SELECT sku, name, unit, on_hand, on_order, reorder_point, reorder_qty, status, supplier, unit_cost
       FROM levels ${where}
      ORDER BY CASE status WHEN 'out' THEN 0 WHEN 'low' THEN 1 ELSE 2 END, name
      LIMIT $5 OFFSET $6`,
    [...params, pageSize + 1, offset],
  );
  const { rows: totals } = await db.query<{ matching: number; low: number; out: number }>(
    `WITH ${STOCK_CTES}
     SELECT count(*)::int AS matching, count(*) FILTER (WHERE status = 'low')::int AS low,
            count(*) FILTER (WHERE status = 'out')::int AS out
       FROM levels ${where}`,
    params,
  );
  const more = rows.length > pageSize;
  const products = rows.slice(0, pageSize).map((r) => ({ ...r, stock_value: round2(Math.max(0, r.on_hand) * r.unit_cost) }));
  return {
    products,
    matching_products: totals[0].matching,
    low_count: totals[0].low,
    out_count: totals[0].out,
    next_cursor: more ? `o:${offset + pageSize}` : null,
  };
}

// ---------------------------------------------------------------------------
// Suppliers
// ---------------------------------------------------------------------------

export interface SupplierRow {
  name: string;
  email: string;
  lead_time_days: number;
  terms: string; // written by the supplier: quoted as data by the tool
  products: number;
  open_orders: number;
}

export async function listSuppliers(db: Client, orgId: string): Promise<SupplierRow[]> {
  const { rows } = await db.query<SupplierRow>(
    `SELECT s.name, s.email, s.lead_time_days::int AS lead_time_days, s.terms,
            (SELECT count(*) FROM products p WHERE p.org_id = s.org_id AND p.supplier_id = s.supplier_id)::int AS products,
            (SELECT count(*) FROM purchase_orders po WHERE po.org_id = s.org_id AND po.supplier_id = s.supplier_id
                AND po.status IN ('submitted', 'approved', 'placed', 'paid'))::int AS open_orders
       FROM suppliers s WHERE s.org_id = $1 ORDER BY s.name LIMIT 100`,
    [orgId],
  );
  return rows;
}

// Finds a supplier in the caller's company by exact name (any letter case). Another company's supplier is
// simply not there (row-level security and the WHERE), so the answer is "not found", never a leak.
async function supplierId(db: Client, orgId: string, name: string): Promise<{ id: number; name: string }> {
  const { rows } = await db.query<{ supplier_id: number; name: string }>(
    "SELECT supplier_id, name FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)",
    [orgId, name.trim()],
  );
  if (rows[0]) return { id: rows[0].supplier_id, name: rows[0].name };
  const { rows: all } = await db.query<{ name: string }>("SELECT name FROM suppliers WHERE org_id = $1 ORDER BY name LIMIT 20", [orgId]);
  throw new InventoryInputError(
    `No supplier called "${name.trim()}" in your company. Your suppliers are: ${all.map((s) => s.name).join(", ") || "(none yet)"}.`,
  );
}

// ---------------------------------------------------------------------------
// Catalogue lookups (names or SKUs typed by the user)
// ---------------------------------------------------------------------------

interface CatalogueProduct {
  product_id: number;
  sku: string;
  name: string;
  unit_cost: number;
  supplier_id: number;
  supplier: string;
}

// Looks up each product by exact name or SKU (any letter case), in the caller's company only.
async function findProducts(db: Client, orgId: string, names: string[]): Promise<Map<string, CatalogueProduct>> {
  const keys = [...new Set(names.map((n) => n.trim().toLowerCase()))];
  const { rows } = await db.query<CatalogueProduct>(
    `SELECT p.product_id, p.sku, p.name, p.unit_cost::float8 AS unit_cost, p.supplier_id, s.name AS supplier
       FROM products p JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
      WHERE p.org_id = $1 AND (lower(p.name) = ANY ($2::text[]) OR lower(p.sku) = ANY ($2::text[]))`,
    [orgId, keys],
  );
  const found = new Map<string, CatalogueProduct>();
  for (const key of keys) {
    const hit = rows.find((r) => r.name.toLowerCase() === key || r.sku.toLowerCase() === key);
    if (hit) found.set(key, hit);
  }
  const missing = keys.filter((k) => !found.has(k));
  if (missing.length > 0) {
    const { rows: some } = await db.query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 30", [orgId]);
    throw new InventoryInputError(
      `Not in your company's catalogue: ${missing.map((m) => `"${m}"`).join(", ")}. Use an exact product name or SKU. ` +
        `Products include: ${some.map((p) => p.name).join(", ") || "(none yet)"}.`,
    );
  }
  return found;
}

// For the purchase-order draft: the exact supplier name and product names, checked in the caller's company.
// If a supplier is known, every product must be one that supplier sells.
export async function checkDraftNames(
  db: Client,
  orgId: string,
  supplier: string | null,
  products: string[],
): Promise<{ supplier: string | null; products: Map<string, string> }> {
  const s = supplier ? await supplierId(db, orgId, supplier) : null;
  const found = products.length ? await findProducts(db, orgId, products) : new Map<string, CatalogueProduct>();
  const other = s ? [...found.values()].filter((p) => p.supplier_id !== s.id) : [];
  if (s && other.length > 0) {
    throw new InventoryInputError(
      `${other.map((p) => `${p.name} comes from ${p.supplier}`).join("; ")}, not from ${s.name}. A purchase order goes to one supplier: ` +
        "start a separate draft for the other supplier.",
    );
  }
  const names = new Map<string, string>();
  for (const [key, p] of found) names.set(key, p.name);
  return { supplier: s?.name ?? null, products: names };
}

// Today's cost and supplier of each named product, for showing a draft (an estimate only).
export async function draftPrices(db: Client, orgId: string, names: string[]): Promise<Map<string, { unit_cost: number; supplier: string }>> {
  const { rows } = await db.query<{ name: string; unit_cost: number; supplier: string }>(
    `SELECT p.name, p.unit_cost::float8 AS unit_cost, s.name AS supplier
       FROM products p JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
      WHERE p.org_id = $1 AND lower(p.name) = ANY ($2::text[])`,
    [orgId, names.map((n) => n.toLowerCase())],
  );
  return new Map(rows.map((r) => [r.name.toLowerCase(), { unit_cost: r.unit_cost, supplier: r.supplier }]));
}

// ---------------------------------------------------------------------------
// Stock movements
// ---------------------------------------------------------------------------

export interface MovementResult {
  product: string;
  sku: string;
  kind: "sale" | "adjustment";
  quantity: number;
  on_hand_before: number;
  on_hand_after: number;
  status: "ok" | "low" | "out";
}

// Records a sale (stock out) or an adjustment (a count correction, damage, a found box). Stock can never go
// below zero. Two movements for the same product take turns (an advisory lock for this transaction), so two
// sales at the same moment can't both use the last units.
export async function recordMovement(
  db: Client,
  orgId: string,
  userId: string,
  input: { product: string; kind: "sale" | "adjustment"; quantity: number; note: string },
): Promise<MovementResult> {
  const p = (await findProducts(db, orgId, [input.product])).get(input.product.trim().toLowerCase())!;
  // A sale is "how many were sold", always positive; a negative sale is a mistake, not a return (that is an adjustment).
  if (input.kind === "sale" && input.quantity < 0) {
    throw new InventoryInputError("A sale is the number of units sold, so it must be positive. To put units back (a return), record an adjustment.");
  }
  const signed = input.kind === "sale" ? -input.quantity : input.quantity;
  if (signed === 0) throw new InventoryInputError("The quantity can't be zero.");
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${orgId}:product:${p.product_id}`]);
  const { rows } = await db.query<{ on_hand: number; reorder_point: number }>(
    `SELECT coalesce((SELECT sum(quantity) FROM stock_movements WHERE org_id = $1 AND product_id = $2), 0)::int AS on_hand,
            (SELECT reorder_point FROM products WHERE org_id = $1 AND product_id = $2) AS reorder_point`,
    [orgId, p.product_id],
  );
  const before = rows[0].on_hand;
  const after = before + signed;
  if (after < 0) {
    throw new InventoryInputError(
      `${p.name} has only ${before} on hand, so a change of ${signed} would take it below zero. Nothing was recorded. ` +
        "Check the quantity, or record an adjustment first if the count is wrong.",
    );
  }
  await db.query(
    "INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, created_by) VALUES ($1, $2, $3, $4, $5, $6)",
    [orgId, p.product_id, signed, input.kind, input.note, userId],
  );
  const status = after <= 0 ? "out" : after <= rows[0].reorder_point ? "low" : "ok";
  return { product: p.name, sku: p.sku, kind: input.kind, quantity: signed, on_hand_before: before, on_hand_after: after, status };
}

// ---------------------------------------------------------------------------
// Purchase orders
// ---------------------------------------------------------------------------

// submitted -> approved (the owner's yes) -> placed (sent to the supplier) -> paid -> received, or cancelled
// before it is paid. Open orders (on their way) are the first four.
export const PO_STATUSES = ["submitted", "approved", "placed", "paid", "received", "cancelled"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

export interface PurchaseOrder {
  po_no: string;
  status: PoStatus;
  supplier: { name: string; email: string; lead_time_days: number };
  notes: string;
  created_at: string;
  created_by_you: boolean;
  approved_at: string | null;
  approved_automatically: boolean;
  placed_at: string | null;
  paid_at: string | null;
  received_at: string | null;
  cancelled_at: string | null;
  expected_by: string | null; // placed and paid orders: the day it was placed + the supplier's lead time
  lines: { product: string; sku: string; quantity: number; unit_cost: number; line_total: number }[];
  total: number;
}

// The approver recorded for an order the playbook lets through without a manager (at or under the limit).
export const AUTO_APPROVER = "auto:under-approval-limit";

const TS = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

export async function getPurchaseOrder(db: Client, orgId: string, userId: string, poNo: string): Promise<PurchaseOrder> {
  const { rows } = await db.query<{
    po_id: number;
    po_no: string;
    status: PoStatus;
    notes: string;
    created_at: string;
    created_by: string;
    approved_at: string | null;
    approved_by: string | null;
    placed_at: string | null;
    paid_at: string | null;
    received_at: string | null;
    cancelled_at: string | null;
    expected_by: string | null;
    supplier: string;
    email: string;
    lead_time_days: number;
  }>(
    `SELECT po.po_id, po.po_no, po.status, po.notes, ${TS("po.created_at")} AS created_at, po.created_by,
            ${TS("po.approved_at")} AS approved_at, po.approved_by, ${TS("po.placed_at")} AS placed_at, ${TS("po.paid_at")} AS paid_at,
            ${TS("po.received_at")} AS received_at, ${TS("po.cancelled_at")} AS cancelled_at,
            -- The supplier's delivery time counts from the day the order reached them (placed), not from approval.
            CASE WHEN po.status IN ('placed', 'paid') THEN to_char((po.placed_at + make_interval(days => s.lead_time_days)) AT TIME ZONE 'UTC', 'YYYY-MM-DD') END AS expected_by,
            s.name AS supplier, s.email, s.lead_time_days::int AS lead_time_days
       FROM purchase_orders po JOIN suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
      WHERE po.org_id = $1 AND upper(po.po_no) = upper($2)`,
    [orgId, poNo.trim()],
  );
  const po = rows[0];
  if (!po) throw new InventoryInputError(`No purchase order ${poNo.trim()} in your company. List them with list_purchase_orders.`);
  const { rows: lines } = await db.query<{ product: string; sku: string; quantity: number; unit_cost: number }>(
    `SELECT p.name AS product, p.sku, l.quantity, l.unit_cost::float8 AS unit_cost
       FROM purchase_order_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
      WHERE l.org_id = $1 AND l.po_id = $2 ORDER BY p.name`,
    [orgId, po.po_id],
  );
  const withTotals = lines.map((l) => ({ ...l, line_total: round2(l.quantity * l.unit_cost) }));
  return {
    po_no: po.po_no,
    status: po.status,
    supplier: { name: po.supplier, email: po.email, lead_time_days: po.lead_time_days },
    notes: po.notes,
    created_at: po.created_at,
    created_by_you: po.created_by === userId,
    approved_at: po.approved_at,
    approved_automatically: po.approved_by === AUTO_APPROVER,
    placed_at: po.placed_at,
    paid_at: po.paid_at,
    received_at: po.received_at,
    cancelled_at: po.cancelled_at,
    expected_by: po.expected_by,
    lines: withTotals,
    total: round2(withTotals.reduce((sum, l) => sum + l.line_total, 0)),
  };
}

export interface PoSummary extends Row {
  po_no: string;
  status: string;
  supplier: string;
  created_at: string;
  lines: number;
  units: number;
  total: number;
}

export async function listPurchaseOrders(db: Client, orgId: string, status: PoStatus | "open" | "all", limit: number): Promise<PoSummary[]> {
  const { rows } = await db.query<PoSummary>(
    `SELECT po.po_no, po.status, s.name AS supplier, to_char(po.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS created_at,
            count(l.product_id)::int AS lines, coalesce(sum(l.quantity), 0)::int AS units,
            coalesce(sum(l.quantity * l.unit_cost), 0)::float8 AS total
       FROM purchase_orders po
       JOIN suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
       LEFT JOIN purchase_order_lines l ON l.org_id = po.org_id AND l.po_id = po.po_id
      WHERE po.org_id = $1
        AND ($2::text = 'all' OR ($2 = 'open' AND po.status IN ('submitted', 'approved', 'placed', 'paid')) OR po.status = $2)
      GROUP BY po.po_id, po.po_no, po.status, s.name, po.created_at
      ORDER BY po.created_at DESC, po.po_id DESC
      LIMIT $3`,
    [orgId, status, limit],
  );
  return rows;
}

// Creates a purchase order. Each line is costed at the product's current unit cost (the server decides, not
// the caller), every product must be one the supplier sells, and the order number is the next free one in
// the company. If the playbook's approval limit covers the total, the order is approved at once; otherwise it
// waits for a manager. With a draftId, a retry returns the order already made instead of making a second one.
export async function createPurchaseOrder(
  db: Client,
  orgId: string,
  userId: string,
  input: { supplier: string; items: { product: string; quantity: number }[]; notes: string; approvalLimit: number | null; draftId?: string },
): Promise<{ order: PurchaseOrder; alreadySubmitted: boolean }> {
  if (input.draftId) {
    const { rows } = await db.query<{ po_no: string }>("SELECT po_no FROM purchase_orders WHERE org_id = $1 AND draft_id = $2", [orgId, input.draftId]);
    if (rows[0]) return { order: await getPurchaseOrder(db, orgId, userId, rows[0].po_no), alreadySubmitted: true };
  }
  if (input.items.length === 0) throw new InventoryInputError("A purchase order needs at least one product.");
  const supplier = await supplierId(db, orgId, input.supplier);
  const found = await findProducts(db, orgId, input.items.map((i) => i.product));
  const lines = new Map<number, { p: CatalogueProduct; quantity: number }>();
  for (const item of input.items) {
    const p = found.get(item.product.trim().toLowerCase())!;
    if (p.supplier_id !== supplier.id) {
      throw new InventoryInputError(`${p.name} is supplied by ${p.supplier}, not ${supplier.name}. Put it on a separate purchase order for ${p.supplier}.`);
    }
    const same = lines.get(p.product_id);
    lines.set(p.product_id, { p, quantity: (same?.quantity ?? 0) + item.quantity });
  }
  const total = round2([...lines.values()].reduce((sum, l) => sum + l.quantity * l.p.unit_cost, 0));
  const autoApprove = input.approvalLimit !== null && total <= input.approvalLimit;

  // Order numbers take turns within the company, so two orders at once never get the same number.
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${orgId}:po-number`]);
  const { rows: next } = await db.query<{ n: number }>(
    "SELECT coalesce(max(substring(po_no FROM 4)::int), 1000) + 1 AS n FROM purchase_orders WHERE org_id = $1",
    [orgId],
  );
  const poNo = `PO-${next[0].n}`;
  const { rows: created } = await db.query<{ po_id: number }>(
    `INSERT INTO purchase_orders (org_id, po_no, supplier_id, status, notes, created_by, approved_by, approved_at, draft_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $4 = 'approved' THEN now() END, $8)
     RETURNING po_id`,
    [orgId, poNo, supplier.id, autoApprove ? "approved" : "submitted", input.notes, userId, autoApprove ? AUTO_APPROVER : null, input.draftId ?? null],
  );
  for (const { p, quantity } of lines.values()) {
    await db.query("INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5)", [
      orgId,
      created[0].po_id,
      p.product_id,
      quantity,
      p.unit_cost,
    ]);
  }
  return { order: await getPurchaseOrder(db, orgId, userId, poNo), alreadySubmitted: false };
}

// Moves an order on, only from the status it must be in. The UPDATE's WHERE checks the status, so two
// managers clicking at once can't both approve (the second finds nothing to change).
async function moveOrder(
  db: Client,
  orgId: string,
  poNo: string,
  from: PoStatus[],
  set: string,
  userId: string,
  action: string,
  hint: Partial<Record<string, string>> = {},
): Promise<number> {
  const { rows } = await db.query<{ po_id: number }>(
    `UPDATE purchase_orders SET ${set}
      WHERE org_id = $1 AND upper(po_no) = upper($2) AND status = ANY ($3::text[])
      RETURNING po_id`,
    [orgId, poNo.trim(), from, userId],
  );
  if (rows[0]) return rows[0].po_id;
  const { rows: current } = await db.query<{ status: string }>("SELECT status FROM purchase_orders WHERE org_id = $1 AND upper(po_no) = upper($2)", [
    orgId,
    poNo.trim(),
  ]);
  if (!current[0]) throw new InventoryInputError(`No purchase order ${poNo.trim()} in your company. List them with list_purchase_orders.`);
  const next = hint[current[0].status];
  throw new InventoryInputError(`Purchase order ${poNo.trim().toUpperCase()} is ${current[0].status}, so it can't be ${action}. Nothing was changed.${next ? ` ${next}` : ""}`);
}

export async function approvePurchaseOrder(db: Client, orgId: string, userId: string, poNo: string): Promise<PurchaseOrder> {
  await moveOrder(db, orgId, poNo, ["submitted"], "status = 'approved', approved_by = $4, approved_at = now()", userId, "approved");
  return getPurchaseOrder(db, orgId, userId, poNo);
}

// The approved order has been sent to the supplier (by email, phone or their portal: outside this app).
export async function placePurchaseOrder(db: Client, orgId: string, userId: string, poNo: string): Promise<PurchaseOrder> {
  await moveOrder(db, orgId, poNo, ["approved"], "status = 'placed', placed_by = $4, placed_at = now()", userId, "placed with the supplier", {
    submitted: "A manager must approve it first (approve_purchase_order).",
  });
  return getPurchaseOrder(db, orgId, userId, poNo);
}

// The supplier has been paid (the payment itself is made in the bank, outside this app).
export async function payPurchaseOrder(db: Client, orgId: string, userId: string, poNo: string): Promise<PurchaseOrder> {
  await moveOrder(db, orgId, poNo, ["placed"], "status = 'paid', paid_by = $4, paid_at = now()", userId, "marked as paid", {
    submitted: "It must be approved and placed with the supplier first.",
    approved: "Place it with the supplier first (place_purchase_order), then record the payment.",
  });
  return getPurchaseOrder(db, orgId, userId, poNo);
}

// Once paid, the money has gone: cancelling is no longer the app's job (a refund is agreed with the supplier).
export async function cancelPurchaseOrder(db: Client, orgId: string, userId: string, poNo: string): Promise<PurchaseOrder> {
  await moveOrder(db, orgId, poNo, ["submitted", "approved", "placed"], "status = 'cancelled', cancelled_by = $4, cancelled_at = now()", userId, "cancelled", {
    paid: "The supplier has already been paid: agree a return or refund with them, then record it as an adjustment.",
  });
  return getPurchaseOrder(db, orgId, userId, poNo);
}

// The delivery arrived: every line goes into stock as a receipt, in the same transaction as the status change.
export async function receivePurchaseOrder(db: Client, orgId: string, userId: string, poNo: string): Promise<PurchaseOrder> {
  const poId = await moveOrder(db, orgId, poNo, ["paid"], "status = 'received', received_by = $4, received_at = now()", userId, "received", {
    submitted: "It must be approved, placed with the supplier and paid before its delivery is received.",
    approved: "It must be placed with the supplier (place_purchase_order) and paid (record_po_payment) before its delivery is received.",
    placed: "The supplier must be paid first (a manager records it with record_po_payment); then the delivery can be received.",
  });
  await db.query(
    `INSERT INTO stock_movements (org_id, product_id, quantity, kind, po_id, note, created_by)
     SELECT org_id, product_id, quantity, 'receipt', po_id, 'Delivery received', $3
       FROM purchase_order_lines WHERE org_id = $1 AND po_id = $2`,
    [orgId, poId, userId],
  );
  return getPurchaseOrder(db, orgId, userId, poNo);
}

// ---------------------------------------------------------------------------
// Reorder suggestions and the reorder form
// ---------------------------------------------------------------------------

export interface ReorderSuggestion {
  supplier: string;
  lead_time_days: number;
  lines: { product: string; sku: string; on_hand: number; on_order: number; reorder_point: number; quantity: number; unit_cost: number; line_total: number }[];
  total: number;
}

// Products whose stock on hand PLUS what is already on order is at or below the reorder point, grouped by
// supplier, each suggested at its reorder quantity. Stock already on order is counted, so an order that is
// on its way is never suggested twice.
export async function suggestReorders(db: Client, orgId: string): Promise<ReorderSuggestion[]> {
  const { rows } = await db.query<{
    supplier: string;
    lead_time_days: number;
    name: string;
    sku: string;
    on_hand: number;
    on_order: number;
    reorder_point: number;
    reorder_qty: number;
    unit_cost: number;
  }>(
    `WITH ${STOCK_CTES}
     SELECT l.supplier, s.lead_time_days::int AS lead_time_days, l.name, l.sku, l.on_hand, l.on_order, l.reorder_point, l.reorder_qty, l.unit_cost
       FROM levels l JOIN suppliers s ON s.org_id = $1 AND s.name = l.supplier
      WHERE l.on_hand + l.on_order <= l.reorder_point
      ORDER BY l.supplier, l.name`,
    [orgId],
  );
  const bySupplier = new Map<string, ReorderSuggestion>();
  for (const r of rows) {
    const group = bySupplier.get(r.supplier) ?? { supplier: r.supplier, lead_time_days: r.lead_time_days, lines: [], total: 0 };
    const line_total = round2(r.reorder_qty * r.unit_cost);
    group.lines.push({ product: r.name, sku: r.sku, on_hand: r.on_hand, on_order: r.on_order, reorder_point: r.reorder_point, quantity: r.reorder_qty, unit_cost: r.unit_cost, line_total });
    group.total = round2(group.total + line_total);
    bySupplier.set(r.supplier, group);
  }
  return [...bySupplier.values()];
}

export interface ReorderFormOptions {
  suppliers: { name: string; lead_time_days: number }[];
  products: { name: string; sku: string; supplier: string; unit: string; unit_cost: number; on_hand: number; on_order: number; reorder_point: number; suggested_qty: number }[];
}

export async function reorderFormOptions(db: Client, orgId: string): Promise<ReorderFormOptions> {
  const { rows: suppliers } = await db.query<{ name: string; lead_time_days: number }>(
    "SELECT name, lead_time_days::int AS lead_time_days FROM suppliers WHERE org_id = $1 ORDER BY name LIMIT 50",
    [orgId],
  );
  const { rows: products } = await db.query<ReorderFormOptions["products"][number]>(
    `WITH ${STOCK_CTES}
     SELECT name, sku, supplier, unit, unit_cost, on_hand, on_order, reorder_point,
            CASE WHEN on_hand + on_order <= reorder_point THEN reorder_qty ELSE 0 END AS suggested_qty
       FROM levels ORDER BY supplier, name LIMIT 200`,
    [orgId],
  );
  return { suppliers, products };
}

// ---------------------------------------------------------------------------
// The KPI dashboard
// ---------------------------------------------------------------------------

export interface InventoryKpis {
  products: number;
  stock_value: number;
  low_count: number;
  out_count: number;
  open_orders: number;
  open_order_value: number;
  awaiting_approval: number;
  received_last_30_days: number;
  attention: { name: string; sku: string; on_hand: number; on_order: number; reorder_point: number; status: string }[];
}

export async function inventoryKpis(db: Client, orgId: string): Promise<InventoryKpis> {
  const { rows } = await db.query<Omit<InventoryKpis, "attention">>(
    `WITH ${STOCK_CTES}
     SELECT (SELECT count(*) FROM levels)::int AS products,
            coalesce((SELECT sum(greatest(on_hand, 0) * unit_cost) FROM levels), 0)::float8 AS stock_value,
            (SELECT count(*) FROM levels WHERE status = 'low')::int AS low_count,
            (SELECT count(*) FROM levels WHERE status = 'out')::int AS out_count,
            (SELECT count(*) FROM purchase_orders WHERE org_id = $1 AND status IN ('submitted', 'approved', 'placed', 'paid'))::int AS open_orders,
            coalesce((SELECT sum(l.quantity * l.unit_cost) FROM purchase_order_lines l
                        JOIN purchase_orders po ON po.org_id = l.org_id AND po.po_id = l.po_id
                       WHERE l.org_id = $1 AND po.status IN ('submitted', 'approved', 'placed', 'paid')), 0)::float8 AS open_order_value,
            (SELECT count(*) FROM purchase_orders WHERE org_id = $1 AND status = 'submitted')::int AS awaiting_approval,
            coalesce((SELECT sum(l.quantity * l.unit_cost) FROM purchase_order_lines l
                        JOIN purchase_orders po ON po.org_id = l.org_id AND po.po_id = l.po_id
                       WHERE l.org_id = $1 AND po.status = 'received' AND po.received_at > now() - interval '30 days'), 0)::float8 AS received_last_30_days`,
    [orgId],
  );
  const { rows: attention } = await db.query<InventoryKpis["attention"][number]>(
    `WITH ${STOCK_CTES}
     SELECT name, sku, on_hand, on_order, reorder_point, status FROM levels WHERE status <> 'ok'
      ORDER BY CASE status WHEN 'out' THEN 0 ELSE 1 END, on_hand - reorder_point, name LIMIT 8`,
    [orgId],
  );
  const r = rows[0];
  return { ...r, stock_value: round2(r.stock_value), open_order_value: round2(r.open_order_value), received_last_30_days: round2(r.received_last_30_days), attention };
}

// ---------------------------------------------------------------------------
// Adding suppliers and products (managers)
// ---------------------------------------------------------------------------

export async function addSupplier(
  db: Client,
  orgId: string,
  input: { name: string; email: string; lead_time_days: number; terms: string },
): Promise<SupplierRow> {
  const { rows } = await db.query<{ name: string }>(
    `INSERT INTO suppliers (org_id, name, email, lead_time_days, terms) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT DO NOTHING RETURNING name`,
    [orgId, input.name, input.email, input.lead_time_days, input.terms],
  );
  if (!rows[0]) throw new InventoryInputError(`Your company already has a supplier called "${input.name}". Nothing was changed.`);
  return { ...input, products: 0, open_orders: 0 };
}

export async function addProduct(
  db: Client,
  orgId: string,
  userId: string,
  input: { sku: string; name: string; unit: string; unit_cost: number; reorder_point: number; reorder_qty: number; supplier: string; opening_stock: number },
): Promise<ProductLevel> {
  const supplier = await supplierId(db, orgId, input.supplier);
  const { rows } = await db.query<{ product_id: number }>(
    `INSERT INTO products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, supplier_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING RETURNING product_id`,
    [orgId, input.sku, input.name, input.unit, input.unit_cost, input.reorder_point, input.reorder_qty, supplier.id],
  );
  if (!rows[0]) throw new InventoryInputError(`Your company already has a product with the SKU ${input.sku} or the name "${input.name}". Nothing was changed.`);
  if (input.opening_stock > 0) {
    await db.query(
      "INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, created_by) VALUES ($1, $2, $3, 'opening', 'Opening stock', $4)",
      [orgId, rows[0].product_id, input.opening_stock, userId],
    );
  }
  const status = input.opening_stock <= 0 ? "out" : input.opening_stock <= input.reorder_point ? "low" : "ok";
  return {
    sku: input.sku,
    name: input.name,
    unit: input.unit,
    on_hand: input.opening_stock,
    on_order: 0,
    reorder_point: input.reorder_point,
    reorder_qty: input.reorder_qty,
    status,
    supplier: supplier.name,
    unit_cost: input.unit_cost,
    stock_value: round2(input.opening_stock * input.unit_cost),
  };
}
