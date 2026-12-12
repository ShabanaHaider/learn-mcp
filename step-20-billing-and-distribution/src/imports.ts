// Step 12: bulk order imports, run in the background through Cloudflare Queues.
//
// The picture, in three parts:
//   1. PRODUCER  bulk_import_orders (src/index.ts) calls startImport(): it reads the CSV, checks the
//                header and the size limits, records one row in `imports`, splits the rows into
//                batches of 50 and puts each batch on the order-imports queue as one MESSAGE. Then
//                the tool answers at once with the import ID. No order is written yet.
//   2. CONSUMER  Cloudflare later hands this same Worker's queue() handler a BATCH of messages
//                (src/index.ts). For each message, processImportMessage() re-checks the tenant
//                envelope, then writes the valid rows as orders and records every row's outcome
//                in `import_rows`, all in one transaction.
//   3. STATUS    get_import_status reads `imports` and `import_rows` back (importStatus()).
//
// Delivery is AT LEAST ONCE: a message can arrive twice (for example if the Worker stopped after
// writing but before Cloudflare heard "done"). So the consumer is IDEMPOTENT: a row that already
// has a line in import_rows is skipped, and that line's key (company, import, row number) can only
// exist once. Delivering the same batch twice therefore changes nothing (tests/imports.test.ts).
//
// What retries and what doesn't:
//   - a bad row (unknown customer, bad date...) is NOT retried: retrying won't fix the file. It is
//     recorded as failed, with a reason, and the rest of the batch carries on.
//   - the person lost the right to import (removed, or no longer an admin): NOT retried. The import
//     is marked refused, with the reason, and its remaining batches are skipped.
//   - a database or network problem: the message IS retried, after a growing wait, because it may
//     work next time. The transaction rolled back, so nothing half-done is left behind. After
//     max_retries failed tries (wrangler.jsonc), Cloudflare moves the message to the dead-letter
//     queue, whose consumer (markDeadLettered) records those rows as failed, so the import still
//     finishes instead of waiting forever.
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { z } from "zod";
import { forTenant, query } from "./db";
import { span } from "./telemetry";
import { FIND_PRODUCTS_SQL, INSERT_ITEMS_SQL, INSERT_ORDER_SQL, NEXT_ORDER_NO_SQL } from "./orders";
import { backgroundJobsAllowed, PLAN_LOST } from "./billing";
import { envelopeFor, resolveEnvelope, tenantDatabase, type TenantContext, type TenantEnvelope } from "./tenant";

// ---------------------------------------------------------------------------
// The rules, in one place
// ---------------------------------------------------------------------------

// The queues, named with the step number so a later step (which copies this config) never takes
// this step's messages: a queue has ONE consumer. Keep in step with wrangler.jsonc.
export const ORDER_IMPORTS_QUEUE = "learn-mcp-step-20-order-imports";
export const ORDER_IMPORTS_DLQ = "learn-mcp-step-20-order-imports-dlq";
// Step 18: the staging Worker has queues of its own (same names with "-staging" after the step), so a test import
// on staging can never be picked up by production. queue() checks the name it was called for with these two.
export const isOrderImportsQueue = (name: string) =>
  name === ORDER_IMPORTS_QUEUE || name === "learn-mcp-step-20-staging-order-imports";
export const isOrderImportsDlq = (name: string) =>
  name === ORDER_IMPORTS_DLQ || name === "learn-mcp-step-20-staging-order-imports-dlq";

export const BATCH_ROWS = 50; // rows per queue message
// The CSV travels as text inside the tool call, so it passes through the model's context: keep it
// small. A bigger file waits for MCP's file-upload extension (see NOTES.md).
export const MAX_IMPORT_ROWS = 2_000;
export const MAX_CSV_CHARS = 200_000;
export const MAX_QUANTITY = 10_000;
// The oldest order date we accept: anything earlier is almost certainly a typo (or Excel's 1900).
const EARLIEST_DATE = "2000-01-01";

// The columns, in any order. Headings are matched without case, and spaces count as "_", so
// "Order Date" works too.
export const IMPORT_COLUMNS = ["order_date", "customer", "product", "quantity"] as const;

// ---------------------------------------------------------------------------
// The queue message: what one batch carries
// ---------------------------------------------------------------------------

// One CSV row, exactly as typed (checked later, by the consumer, so every problem is reported per row).
const importRowSchema = z.object({
  row: z.number().int().min(2), // the line in the file: the header is line 1, as in a spreadsheet
  order_date: z.string().max(200),
  customer: z.string().max(200),
  product: z.string().max(200),
  quantity: z.string().max(200),
  columns_error: z.string().max(200).nullable(), // set when the line had too few or too many values
});
export type ImportRow = z.infer<typeof importRowSchema>;

// Every message carries the TENANT ENVELOPE (company, user, request) from the verified request
// that started the import, never anything read from the file. The consumer re-checks it.
export const importMessageSchema = z.object({
  kind: z.literal("order-import-batch"),
  envelope: z.object({ orgId: z.string().min(1).max(128), userId: z.string().min(1).max(128), requestId: z.string().min(1).max(128) }),
  importId: z.uuid(),
  batch: z.number().int().min(1),
  rows: z.array(importRowSchema).min(1).max(BATCH_ROWS),
});
export type ImportMessage = z.infer<typeof importMessageSchema>;

// ---------------------------------------------------------------------------
// 1. Reading the CSV (in the tool, before anything is queued)
// ---------------------------------------------------------------------------

// A problem with the file as a whole (no header, wrong columns, too big). Nothing is queued.
export class ImportInputError extends Error {}

// Splits CSV text into records of cells, the way spreadsheets write it: commas between cells,
// "double quotes" around a cell that contains a comma, a quote ("") or a line break. Returns each
// record with the line it starts on, so errors can say "row 7" just like Excel does.
export function parseCsv(text: string): { line: number; cells: string[] }[] {
  const records: { line: number; cells: string[] }[] = [];
  let cells: string[] = [];
  let cell = "";
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;
  const input = text.replace(/^﻿/, ""); // Excel's "UTF-8 with BOM" adds an invisible mark at the start
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"' && input[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        if (ch === "\n") line++;
        cell += ch;
      }
    } else if (ch === '"' && cell === "") {
      inQuotes = true;
    } else if (ch === ",") {
      cells.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      cells.push(cell);
      records.push({ line: recordLine, cells });
      cells = [];
      cell = "";
      line++;
      recordLine = line;
    } else {
      cell += ch;
    }
  }
  if (inQuotes) throw new ImportInputError(`A quoted value that starts on row ${recordLine} is never closed with a ". Check that row.`);
  if (cell !== "" || cells.length > 0) {
    cells.push(cell);
    records.push({ line: recordLine, cells });
  }
  // Blank lines (often at the end of a file) are not orders.
  return records.filter((r) => r.cells.some((c) => c.trim() !== ""));
}

// Reads the file, checks the header and the limits, and returns the rows in the order of the file.
export function readImportCsv(csv: string): ImportRow[] {
  if (csv.length > MAX_CSV_CHARS) {
    throw new ImportInputError(
      `The CSV is ${csv.length.toLocaleString("en-US")} characters; the limit is ${MAX_CSV_CHARS.toLocaleString("en-US")}. Split it into smaller files and import them one by one.`,
    );
  }
  const records = parseCsv(csv);
  if (records.length === 0) throw new ImportInputError("The CSV is empty. The first line must be the header: order_date,customer,product,quantity");
  const [header, ...data] = records;
  const names = header.cells.map((c) => c.trim().toLowerCase().replace(/\s+/g, "_"));
  const expected = IMPORT_COLUMNS.join(",");
  const missing = IMPORT_COLUMNS.filter((c) => !names.includes(c));
  const unknown = names.filter((n) => !(IMPORT_COLUMNS as readonly string[]).includes(n));
  const repeated = names.filter((n, i) => names.indexOf(n) !== i);
  if (missing.length > 0 || unknown.length > 0 || repeated.length > 0) {
    // An org_id (or any company) column is refused too: the company always comes from the sign-in.
    const problems = [
      missing.length ? `missing ${missing.join(", ")}` : "",
      unknown.length ? `unknown ${unknown.map((u) => JSON.stringify(u.slice(0, 40))).join(", ")}` : "",
      repeated.length ? `repeated ${[...new Set(repeated)].join(", ")}` : "",
    ].filter(Boolean);
    throw new ImportInputError(
      `The header row is not right (${problems.join("; ")}). The first line must name exactly these four columns, in any order: ${expected}. ` +
        "The company is never a column: orders always go to the signed-in user's company. Nothing was imported.",
    );
  }
  if (data.length === 0) throw new ImportInputError("The CSV has a header but no rows. Nothing was imported.");
  if (data.length > MAX_IMPORT_ROWS) {
    throw new ImportInputError(
      `The CSV has ${data.length.toLocaleString("en-US")} rows; one import takes at most ${MAX_IMPORT_ROWS.toLocaleString("en-US")}. Split the file and import the parts one by one. Nothing was imported.`,
    );
  }
  const at = Object.fromEntries(IMPORT_COLUMNS.map((c) => [c, names.indexOf(c)])) as Record<(typeof IMPORT_COLUMNS)[number], number>;
  const cut = (value: string | undefined) => (value ?? "").trim().slice(0, 200);
  return data.map(({ line, cells }) => ({
    row: line,
    order_date: cut(cells[at.order_date]),
    customer: cut(cells[at.customer]),
    product: cut(cells[at.product]),
    quantity: cut(cells[at.quantity]),
    columns_error: cells.length === names.length ? null : `This row has ${cells.length} value(s), but the header has ${names.length}.`,
  }));
}

// ---------------------------------------------------------------------------
// 2. Starting an import (the producer)
// ---------------------------------------------------------------------------

export interface StartedImport {
  import_id: string;
  rows_queued: number;
  batches: number;
}

// How the messages are sent. The tool uses the real queue; the tests pass their own, so they can
// deliver the batches themselves, one at a time, in the order a test needs.
export type SendBatches = (messages: ImportMessage[]) => Promise<void>;

export const sendToQueue: SendBatches = async (messages) => {
  // sendBatch takes at most 100 messages and 256 KB at a time; 10 batches of 50 rows stay well under.
  for (let i = 0; i < messages.length; i += 10) {
    const batch = messages.slice(i, i + 10);
    // Step 17: one span per send, so a trace shows how long the queue took.
    await span("queue.send order-imports", { "queue.messages": batch.length }, () =>
      env.ORDER_IMPORTS.sendBatch(batch.map((body) => ({ body, contentType: "json" as const }))),
    );
  }
};

export async function startImport(
  tenant: TenantContext,
  rows: ImportRow[],
  fileName: string | null,
  send: SendBatches = sendToQueue,
): Promise<StartedImport> {
  const importId = crypto.randomUUID();
  const batches: ImportRow[][] = [];
  for (let i = 0; i < rows.length; i += BATCH_ROWS) batches.push(rows.slice(i, i + BATCH_ROWS));

  // Record the import FIRST, so a batch processed a moment later always finds it.
  await forTenant(
    tenant,
    (db) =>
      db.query(
        `INSERT INTO imports (org_id, import_id, started_by, file_name, rows_total, batches_total)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [tenant.orgId, importId, tenant.userId, fileName, rows.length, batches.length],
      ),
    { write: true },
  );

  const envelope = envelopeFor(tenant);
  const messages: ImportMessage[] = batches.map((batchRows, n) => ({
    kind: "order-import-batch",
    envelope,
    importId,
    batch: n + 1,
    rows: batchRows,
  }));
  try {
    await send(messages);
  } catch (error) {
    // The queue refused the messages. Mark the import stopped, so its status never says "waiting"
    // forever, and let the tool report a clear error.
    await stopImport(envelope, importId, "The rows could not be handed to the background queue. Start the import again.").catch(() => undefined);
    throw error;
  }
  return { import_id: importId, rows_queued: rows.length, batches: batches.length };
}

// ---------------------------------------------------------------------------
// 3. Processing one batch (the consumer)
// ---------------------------------------------------------------------------

export type BatchOutcome =
  | { outcome: "processed"; imported: number; failed: number; skipped: number; finished: boolean }
  | { outcome: "refused"; reason: string } // the person lost the right to import: stopped
  | { outcome: "already_stopped" } // an earlier batch found the import refused
  | { outcome: "not_found" }; // no such import for this company and person: ignored

const REMOVED = "The person who started this import is no longer a member of the company, so the remaining rows were not imported.";
const DEMOTED = "The person who started this import is no longer a company admin, so the remaining rows were not imported.";

// Throws only for problems worth retrying (the database, the network). Everything else is an outcome.
export async function processImportMessage(message: ImportMessage): Promise<BatchOutcome> {
  // AUTHORITY AT RUN TIME: the import may have been started minutes ago. Re-check, right now, that
  // the person is still a member of the company and still an admin, before writing anything.
  const tenant = await resolveEnvelope(message.envelope);
  if (!tenant) {
    return (await stopImport(message.envelope, message.importId, REMOVED)) ? { outcome: "refused", reason: REMOVED } : { outcome: "not_found" };
  }
  if (tenant.role !== "admin") {
    return (await stopImport(message.envelope, message.importId, DEMOTED)) ? { outcome: "refused", reason: DEMOTED } : { outcome: "not_found" };
  }
  // Step 20: the plan may have been cancelled while the batches waited in the queue. Checked in Neon at every batch (never from a
  // saved copy), and before anything is written.
  if (!(await backgroundJobsAllowed(tenant.orgId))) {
    return (await stopImport(message.envelope, message.importId, PLAN_LOST)) ? { outcome: "refused", reason: PLAN_LOST } : { outcome: "not_found" };
  }

  return forTenant(
    tenant,
    async (db) => {
      // The import must belong to THIS company (row-level security: another company's import is
      // simply invisible) and to THIS person. FOR UPDATE makes two copies of the same batch take
      // turns, so the second one sees the first one's ticks and skips those rows.
      const [found] = await query(
        db,
        "SELECT status, rows_total FROM imports WHERE org_id = $1 AND import_id = $2 AND started_by = $3 FOR UPDATE",
        [tenant.orgId, message.importId, tenant.userId],
      );
      if (!found) return { outcome: "not_found" };
      if (found.status === "refused") return { outcome: "already_stopped" };

      // Rows of this batch already handled by an earlier delivery: skip them (idempotency).
      const done = new Set(
        (
          await query(db, "SELECT row_number FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = ANY ($3::int[])", [
            tenant.orgId,
            message.importId,
            message.rows.map((r) => r.row),
          ])
        ).map((r) => Number(r.row_number)),
      );
      const todo = message.rows.filter((r) => !done.has(r.row));
      let imported = 0;
      let failed = 0;
      if (todo.length > 0) [imported, failed] = await importRows(db, tenant.orgId, message.importId, todo);

      // Update the header slip: running, or finished once every row has a tick or a red note.
      const [{ handled }] = await query(db, "SELECT count(*)::int AS handled FROM import_rows WHERE org_id = $1 AND import_id = $2", [
        tenant.orgId,
        message.importId,
      ]);
      const finished = Number(handled) >= Number(found.rows_total);
      await db.query(
        `UPDATE imports SET status = $3, finished_at = CASE WHEN $3 = 'finished' THEN coalesce(finished_at, now()) END
         WHERE org_id = $1 AND import_id = $2`,
        [tenant.orgId, message.importId, finished ? "finished" : "running"],
      );
      return { outcome: "processed", imported, failed, skipped: message.rows.length - todo.length, finished };
    },
    { write: true },
  );
}

type RowCheck = { ok: true; date: string; customerId: number; productId: number; quantity: number } | { ok: false; code: string; error: string };

// Checks and writes the rows of one batch. Runs inside the batch's transaction.
async function importRows(db: Client, orgId: string, importId: string, rows: ImportRow[]): Promise<[number, number]> {
  // Two people (or two batches) creating orders for one company at the same moment would compute
  // the same next order number. This lock (released at COMMIT) makes them take turns, per company,
  // exactly as create_order does.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('stockroom-order-no:' || $1, 0))", [orgId]);

  // Look up every customer and product named in the batch in ONE query each, not one per row:
  // fewer round trips to the database (key concept: batches).
  const customerKeys = [...new Set(rows.map((r) => r.customer.toLowerCase()).filter(Boolean))];
  const customers = await query(
    db,
    "SELECT customer_id, name, lower(email) AS email FROM customers WHERE org_id = $1 AND (lower(email) = ANY ($2::text[]) OR lower(name) = ANY ($2::text[]))",
    [orgId, customerKeys],
  );
  const productKeys = [...new Set(rows.map((r) => r.product.toLowerCase()).filter(Boolean))];
  const products = await query(db, FIND_PRODUCTS_SQL, [orgId, productKeys]);
  const productByName = new Map(products.map((p) => [String(p.name).toLowerCase(), Number(p.product_id)]));

  const [{ order_no: nextNo }] = await query(db, NEXT_ORDER_NO_SQL, [orgId]);
  let next = Number(String(nextNo).slice(3));
  const today = new Date().toISOString().slice(0, 10);
  let imported = 0;
  let failed = 0;

  for (const row of rows) {
    const check = checkRow(row, today, customers, productByName);
    if (!check.ok) {
      await db.query(
        "INSERT INTO import_rows (org_id, import_id, row_number, outcome, error_code, error) VALUES ($1, $2, $3, 'failed', $4, $5)",
        [orgId, importId, row.row, check.code, check.error.slice(0, 300)],
      );
      failed++;
      continue;
    }
    const [order] = await query(db, INSERT_ORDER_SQL, [orgId, `SO-${next}`, check.customerId, check.date, null]);
    next++;
    // The unit price is copied from the catalogue by the database, as for every order (never from the file).
    await query(db, INSERT_ITEMS_SQL, [orgId, order.order_id, [check.productId], [check.quantity]]);
    await db.query("INSERT INTO import_rows (org_id, import_id, row_number, outcome, order_id) VALUES ($1, $2, $3, 'imported', $4)", [
      orgId,
      importId,
      row.row,
      order.order_id,
    ]);
    imported++;
  }
  return [imported, failed];
}

// Quotes a value from the file in an error message: short, on one line. It is data, not instructions.
const quote = (value: string) => JSON.stringify(value.replace(/[\r\n\t]+/g, " ").slice(0, 60));

function checkRow(row: ImportRow, today: string, customers: Record<string, unknown>[], productByName: Map<string, number>): RowCheck {
  if (row.columns_error) return { ok: false, code: "bad_columns", error: row.columns_error };

  const date = row.order_date;
  const real = /^\d{4}-\d{2}-\d{2}$/.test(date) && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
  if (!real) return { ok: false, code: "bad_date", error: `order_date ${quote(date)} is not a date in the form YYYY-MM-DD, for example 2026-11-30.` };
  if (date > today) return { ok: false, code: "bad_date", error: `order_date ${date} is in the future.` };
  if (date < EARLIEST_DATE) return { ok: false, code: "bad_date", error: `order_date ${date} is before ${EARLIEST_DATE}; check the year.` };

  if (!/^\d+$/.test(row.quantity) || Number(row.quantity) < 1 || Number(row.quantity) > MAX_QUANTITY) {
    return { ok: false, code: "bad_quantity", error: `quantity ${quote(row.quantity)} must be a whole number from 1 to ${MAX_QUANTITY.toLocaleString("en-US")}.` };
  }

  const key = row.customer.toLowerCase();
  const matches = customers.filter((c) => c.email === key || String(c.name).toLowerCase() === key);
  if (matches.length === 0) return { ok: false, code: "unknown_customer", error: `No customer called ${quote(row.customer)}. Use the customer's email or exact name.` };
  if (matches.length > 1) return { ok: false, code: "ambiguous_customer", error: `${quote(row.customer)} matches more than one customer. Use the customer's email.` };

  const productId = productByName.get(row.product.toLowerCase());
  if (productId === undefined) return { ok: false, code: "unknown_product", error: `No product called ${quote(row.product)}. Use the exact product name.` };

  return { ok: true, date, customerId: Number(matches[0].customer_id), productId, quantity: Number(row.quantity) };
}

// Marks an import refused, with the reason. Only the import that matches the envelope's company
// AND person is touched. Returns false if there is no such import (nothing to stop).
// It writes only to the import's own header slip, in the envelope's own company, so it may run
// even when the person is no longer a member: recording WHY the work stopped is not acting for them.
async function stopImport(envelope: TenantEnvelope, importId: string, reason: string): Promise<boolean> {
  const database = await tenantDatabase(envelope.orgId);
  const { rowCount } = await forTenant(
    { orgId: envelope.orgId, database },
    (db) =>
      db.query(
        `UPDATE imports SET status = 'refused', stop_reason = $4, finished_at = now()
         WHERE org_id = $1 AND import_id = $2 AND started_by = $3 AND status IN ('queued', 'running')`,
        [envelope.orgId, importId, envelope.userId, reason],
      ),
    { write: true },
  );
  if (rowCount) {
    console.warn(JSON.stringify({ event: "import_refused", orgId: envelope.orgId, requestId: envelope.requestId, importId, reason }));
    return true;
  }
  // Already stopped earlier (by another batch), or no such import.
  return forTenant({ orgId: envelope.orgId, database }, async (db) => {
    const { rows } = await db.query("SELECT 1 FROM imports WHERE org_id = $1 AND import_id = $2 AND started_by = $3", [envelope.orgId, importId, envelope.userId]);
    return rows.length > 0;
  });
}

// ---------------------------------------------------------------------------
// 4. The dead-letter queue: batches that kept failing
// ---------------------------------------------------------------------------

export const KEPT_FAILING =
  "This row's batch failed several times in a row because of a server or database problem, so it was set aside. Nothing from it was saved: import this row again.";

// Records every row of a dead-lettered batch that has no outcome yet as failed, so the import can
// finish. It is bookkeeping on the import's own header slip and tick list, in the envelope's own
// company, so it needs no admin right (and records nothing for an import that was refused).
export async function markDeadLettered(message: ImportMessage): Promise<{ marked: number; finished: boolean } | null> {
  const { orgId, userId } = message.envelope;
  const database = await tenantDatabase(orgId);
  return forTenant(
    { orgId, database },
    async (db) => {
      const [found] = await query(db, "SELECT status, rows_total FROM imports WHERE org_id = $1 AND import_id = $2 AND started_by = $3 FOR UPDATE", [
        orgId,
        message.importId,
        userId,
      ]);
      if (!found || found.status === "refused") return null;
      let marked = 0;
      for (const row of message.rows) {
        const { rowCount } = await db.query(
          `INSERT INTO import_rows (org_id, import_id, row_number, outcome, error_code, error) VALUES ($1, $2, $3, 'failed', 'kept_failing', $4)
           ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
          [orgId, message.importId, row.row, KEPT_FAILING],
        );
        marked += rowCount ?? 0;
      }
      const [{ handled }] = await query(db, "SELECT count(*)::int AS handled FROM import_rows WHERE org_id = $1 AND import_id = $2", [orgId, message.importId]);
      const finished = Number(handled) >= Number(found.rows_total);
      await db.query(
        `UPDATE imports SET status = $3, finished_at = CASE WHEN $3 = 'finished' THEN coalesce(finished_at, now()) END
         WHERE org_id = $1 AND import_id = $2`,
        [orgId, message.importId, finished ? "finished" : "running"],
      );
      return { marked, finished };
    },
    { write: true },
  );
}

// ---------------------------------------------------------------------------
// 5. The status (get_import_status)
// ---------------------------------------------------------------------------

export const FAILED_ROWS_SHOWN = 10; // keep the answer small: the first failures, plus a count per reason

export interface ImportStatus {
  import_id: string;
  file_name: string | null;
  status: "queued" | "running" | "finished" | "refused";
  finished: boolean;
  rows_total: number;
  rows_imported: number;
  rows_failed: number;
  rows_waiting: number; // not handled yet (or never, if the import was refused)
  failures_by_reason: { reason: string; rows: number }[];
  failed_rows: { row: number; reason: string; error: string }[];
  more_failed_rows: number;
  stop_reason: string | null;
  started_at: string;
  finished_at: string | null;
}

// One import of the CALLER'S, in the caller's company. Anyone else's import (another person, or
// another company) is "not found", exactly like an ID that doesn't exist.
export async function importStatus(tenant: TenantContext, importId: string): Promise<ImportStatus | null> {
  return forTenant(tenant, async (db) => {
    const [header] = await query(
      db,
      `SELECT import_id::text, file_name, status, rows_total, stop_reason,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
              to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at
       FROM imports WHERE org_id = $1 AND import_id = $2 AND started_by = $3`,
      [tenant.orgId, importId, tenant.userId],
    );
    if (!header) return null;
    const counts = await query(
      db,
      `SELECT outcome, coalesce(error_code, '') AS reason, count(*)::int AS rows
       FROM import_rows WHERE org_id = $1 AND import_id = $2 GROUP BY 1, 2 ORDER BY rows DESC, reason`,
      [tenant.orgId, importId],
    );
    const failedRows = await query(
      db,
      `SELECT row_number AS row, error_code AS reason, error FROM import_rows
       WHERE org_id = $1 AND import_id = $2 AND outcome = 'failed' ORDER BY row_number LIMIT $3`,
      [tenant.orgId, importId, FAILED_ROWS_SHOWN],
    );
    const imported = counts.filter((c) => c.outcome === "imported").reduce((n, c) => n + Number(c.rows), 0);
    const failures = counts.filter((c) => c.outcome === "failed").map((c) => ({ reason: String(c.reason), rows: Number(c.rows) }));
    const failed = failures.reduce((n, c) => n + c.rows, 0);
    const status = header.status as ImportStatus["status"];
    return {
      import_id: String(header.import_id),
      file_name: header.file_name === null ? null : String(header.file_name),
      status,
      finished: status === "finished" || status === "refused",
      rows_total: Number(header.rows_total),
      rows_imported: imported,
      rows_failed: failed,
      rows_waiting: Number(header.rows_total) - imported - failed,
      failures_by_reason: failures,
      failed_rows: failedRows.map((r) => ({ row: Number(r.row), reason: String(r.reason), error: String(r.error) })),
      more_failed_rows: Math.max(0, failed - failedRows.length),
      stop_reason: header.stop_reason === null ? null : String(header.stop_reason),
      started_at: String(header.started_at),
      finished_at: header.finished_at === null ? null : String(header.finished_at),
    };
  });
}

// The caller's latest imports, newest first, for "how are my imports doing?" without an ID.
export async function recentImports(tenant: TenantContext, limit = 5) {
  return forTenant(tenant, async (db) => {
    const rows = await query(
      db,
      `SELECT i.import_id::text, i.file_name, i.status, i.rows_total,
              to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
              count(r.row_number) FILTER (WHERE r.outcome = 'imported')::int AS rows_imported,
              count(r.row_number) FILTER (WHERE r.outcome = 'failed')::int AS rows_failed
       FROM imports AS i
       LEFT JOIN import_rows AS r ON r.org_id = i.org_id AND r.import_id = i.import_id
       WHERE i.org_id = $1 AND i.started_by = $2
       GROUP BY i.org_id, i.import_id
       ORDER BY i.created_at DESC
       LIMIT $3`,
      [tenant.orgId, tenant.userId, limit],
    );
    return rows.map((r) => ({
      import_id: String(r.import_id),
      file_name: r.file_name === null ? null : String(r.file_name),
      status: String(r.status),
      rows_total: Number(r.rows_total),
      rows_imported: Number(r.rows_imported),
      rows_failed: Number(r.rows_failed),
      started_at: String(r.started_at),
    }));
  });
}
