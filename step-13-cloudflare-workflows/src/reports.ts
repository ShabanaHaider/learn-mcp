// Step 13: year-end sales reports, run as a DURABLE job with Cloudflare Workflows.
//
// The picture, in three parts:
//   1. START     start_sales_report (src/index.ts) calls startReport(): it works out the fiscal year's
//                dates from the company's settings, records one row in `sales_reports`, and creates
//                one run (an INSTANCE) of SalesReportWorkflow with the same ID. It answers at once
//                with that report ID. Nothing has been read yet.
//   2. THE RUN   Cloudflare runs SalesReportWorkflow.run() below as a series of named STEPS:
//                  "check the request"            is the person still a member? which dates?
//                  "read orders, page 1, 2, ..."  50 orders at a time, each page added up on its own
//                  "pause after page N"           a short step.sleep, so a big report never hogs the database
//                  "save the report"              the year's figures, saved in Neon, stage awaiting_approval
//                  "wait for a manager's approval"  step.waitForEvent: the run sleeps (no CPU, no cost)
//                                                 until approve_report sends the event, or 7 days pass
//                  "check the approval and publish" re-checks both people's rights, then publishes
//                Every finished step's RESULT is saved by Cloudflare. If the Worker crashes or is
//                redeployed, the run starts again from the top, but each finished step is NOT run
//                again: its saved result is handed straight back. So code OUTSIDE steps must only
//                decide things from those saved results (no database calls, no clock, no random).
//   3. STATUS    get_report_status reads the `sales_reports` row and asks the Workflow for the run's
//                own status (reportStatus()). approve_report (admins only) records the approval and
//                sends the event the run is waiting for (approveReport()).
//
// Retries: a step that throws (database or network problem) is tried again after 5, 10, 20 seconds
// (STEP_RETRIES). That is why every step is IDEMPOTENT: it SETS values ("stage = reading,
// orders_read = 100") instead of adding to them, and the report is saved under its own key, so a
// step that runs twice leaves exactly the same row. If a step still fails after its retries, the
// run records "failed" with the step's name and stops (and the dashboard shows it as Errored).
//
// Authority at run time (AGENTS.md): the run can last days, so before reading or publishing, a step
// re-checks in the sign-in database that the person who asked is STILL a member, and before
// publishing that the approver is STILL an admin. If not, the run ends as "refused", with the reason.
import { env, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { z } from "zod";
import { forTenant, query } from "./db";
import { getSettings } from "./settings";
import { currentRole, envelopeFor, resolveEnvelope, tenantDatabase, type TenantContext, type TenantEnvelope } from "./tenant";

// ---------------------------------------------------------------------------
// The rules, in one place
// ---------------------------------------------------------------------------

// The Workflow's name in your Cloudflare account (wrangler.jsonc). Named with the step number,
// because a Workflow name must be unique in the account.
export const SALES_REPORT_WORKFLOW = "learn-mcp-step-13-sales-report";
// The type of event approve_report sends and the last step waits for.
export const APPROVAL_EVENT = "report-approval";
// Orders read per step. Small on purpose, so you can watch a report move through its pages; a real
// client with 100,000 orders a year would use a few thousand per page.
export const ORDERS_PER_PAGE = 50;
// A ceiling, so a run can never loop for ever: 400 pages of 50 = 20,000 orders a year. A Workflow may
// have at most 1,024 steps on the free plan (10,000 on paid), and each page is a read step plus a
// pause step, so 400 pages (about 800 steps) stays under it. A bigger client gets bigger pages.
export const MAX_PAGES = 400;
// A short pause between pages: the run sleeps (step.sleep) and uses no CPU meanwhile.
export const PAUSE_BETWEEN_PAGES = "2 seconds";
// How long a report waits for an approval before it expires.
export const APPROVAL_TIMEOUT = "7 days";
// Retries for every step that touches the database: 3 more tries, waiting 5 s, 10 s, 20 s.
export const STEP_RETRIES: WorkflowStepConfig = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" };
// How many products and customers the report lists (the rest are counted, not listed).
export const TOP = 10;

export type Stage = "queued" | "reading" | "awaiting_approval" | "approved" | "published" | "refused" | "expired" | "failed";
export const IN_PROGRESS: Stage[] = ["queued", "reading", "awaiting_approval", "approved"];
const FINAL: Stage[] = ["published", "refused", "expired", "failed"];

// What the run is given when it starts: the TENANT ENVELOPE from the verified request (never
// anything typed by the model) and the report's ID. Everything else is read from Neon.
const envelopeSchema = z.object({ orgId: z.string().min(1).max(128), userId: z.string().min(1).max(128), requestId: z.string().min(1).max(128) });
export const reportParamsSchema = z.object({ envelope: envelopeSchema, reportId: z.uuid() });
export type ReportParams = z.infer<typeof reportParamsSchema>;

// What approve_report sends. The run checks it again, and checks it matches the approval recorded in Neon.
export const approvalPayloadSchema = z.object({ approverId: z.string().min(1).max(128), requestId: z.string().min(1).max(128) });
export type ApprovalPayload = z.infer<typeof approvalPayloadSchema>;

const REMOVED = "The person who asked for this report is no longer a member of the company, so the report was stopped.";
const APPROVER_DEMOTED = "The admin who approved this report is no longer a company admin, so it was not published. Another admin can start a new report and approve it.";
const APPROVAL_MISMATCH = "The approval the run received doesn't match the approval recorded for this report, so it was not published.";
const EXPIRED = `Nobody approved this report within ${APPROVAL_TIMEOUT}, so it expired without being published. Start a new report if it is still needed.`;

// ---------------------------------------------------------------------------
// The figures: added up page by page, then combined
// ---------------------------------------------------------------------------

// One line of a total: how many orders, units and how much money (in cents, a whole number, so
// adding pages together never makes rounding errors, like keeping a ledger in paisa).
interface Bucket {
  orders: number;
  units: number;
  cents: number;
}
interface NamedBucket extends Bucket {
  name: string;
}
// The totals of ONE page of orders. Pages never share an order, so their totals can simply be added.
export interface PageTotals {
  orders: number;
  units: number;
  cents: number;
  byMonth: Record<string, Bucket>; // "2025-07"
  byProduct: Record<string, NamedBucket>; // by product ID
  byCustomer: Record<string, NamedBucket>; // by customer ID
}

// The finished report: small, figures only, never the raw rows (book lesson 17.2: shape the result).
export interface ReportFigures {
  currency: string;
  period_start: string;
  period_end: string;
  complete_year: boolean; // false while the fiscal year is still running (figures to date)
  orders: number;
  units: number;
  revenue: number;
  by_month: { month: string; orders: number; units: number; revenue: number }[];
  top_products: { product: string; orders: number; units: number; revenue: number }[];
  top_customers: { customer: string; orders: number; revenue: number }[];
  products_sold: number;
  customers_buying: number;
}

const money = (cents: number) => Math.round(cents) / 100;

function add(into: Record<string, Bucket | NamedBucket>, key: string, orders: number, units: number, cents: number, name?: string) {
  const b = into[key] ?? (name === undefined ? { orders: 0, units: 0, cents: 0 } : { name, orders: 0, units: 0, cents: 0 });
  b.orders += orders;
  b.units += units;
  b.cents += cents;
  into[key] = b;
}

// Every month of the period, "2025-07" to "2026-06", so a month with no sales still shows as 0.
function monthsOf(periodStart: string, periodEnd: string): string[] {
  const months: string[] = [];
  const d = new Date(`${periodStart.slice(0, 7)}-01T00:00:00Z`);
  while (d.toISOString().slice(0, 7) <= periodEnd.slice(0, 7)) {
    months.push(d.toISOString().slice(0, 7));
    d.setUTCMonth(d.getUTCMonth() + 1);
  }
  return months;
}

// Adds the pages together into the finished report. Pure arithmetic on saved step results.
export function combinePages(pages: PageTotals[], period: { start: string; end: string; currency: string; today: string }): ReportFigures {
  const total: PageTotals = { orders: 0, units: 0, cents: 0, byMonth: {}, byProduct: {}, byCustomer: {} };
  for (const p of pages) {
    total.orders += p.orders;
    total.units += p.units;
    total.cents += p.cents;
    for (const [k, b] of Object.entries(p.byMonth)) add(total.byMonth, k, b.orders, b.units, b.cents);
    for (const [k, b] of Object.entries(p.byProduct)) add(total.byProduct, k, b.orders, b.units, b.cents, b.name);
    for (const [k, b] of Object.entries(p.byCustomer)) add(total.byCustomer, k, b.orders, b.units, b.cents, b.name);
  }
  const biggest = (a: Bucket & { name: string }, b: Bucket & { name: string }) => b.cents - a.cents || a.name.localeCompare(b.name);
  const products = Object.values(total.byProduct).sort(biggest);
  const customers = Object.values(total.byCustomer).sort(biggest);
  return {
    currency: period.currency,
    period_start: period.start,
    period_end: period.end,
    complete_year: period.end < period.today,
    orders: total.orders,
    units: total.units,
    revenue: money(total.cents),
    by_month: monthsOf(period.start, period.end).map((month) => {
      const b = total.byMonth[month] ?? { orders: 0, units: 0, cents: 0 };
      return { month, orders: b.orders, units: b.units, revenue: money(b.cents) };
    }),
    top_products: products.slice(0, TOP).map((b) => ({ product: b.name, orders: b.orders, units: b.units, revenue: money(b.cents) })),
    top_customers: customers.slice(0, TOP).map((b) => ({ customer: b.name, orders: b.orders, revenue: money(b.cents) })),
    products_sold: products.length,
    customers_buying: customers.length,
  };
}

// ---------------------------------------------------------------------------
// What each step does (plain async functions, so the tests can call them directly too)
// ---------------------------------------------------------------------------

type Checked = { kind: "ok"; start: string; end: string; currency: string; stage: Stage } | { kind: "refused"; reason: string } | { kind: "not_found" };

// Step "check the request": the person is still a member, and the report belongs to THIS company
// and THIS person. A run whose envelope doesn't match its report finds nothing and does nothing.
export async function checkRequest(params: ReportParams): Promise<Checked> {
  const tenant = await resolveEnvelope(params.envelope);
  if (!tenant) return { kind: "refused", reason: REMOVED };
  const [row] = await forTenant(tenant, (db) =>
    query(
      db,
      `SELECT to_char(period_start, 'YYYY-MM-DD') AS start, to_char(period_end, 'YYYY-MM-DD') AS "end", currency, stage
       FROM sales_reports WHERE org_id = $1 AND report_id = $2 AND started_by = $3`,
      [tenant.orgId, params.reportId, tenant.userId],
    ),
  );
  if (!row) return { kind: "not_found" };
  return { kind: "ok", start: String(row.start), end: String(row.end), currency: String(row.currency), stage: row.stage as Stage };
}

type PageResult = { kind: "page"; count: number; lastOrderId: number; totals: PageTotals } | { kind: "refused"; reason: string };

// One "read orders, page N" step: the next ORDERS_PER_PAGE orders of the period after `afterOrderId`
// (keyset paging: "the orders after number 1234", which stays correct even if orders are added
// meanwhile), added up by month, product and customer. Only the totals are returned (and saved),
// never the rows. It also SETS the progress on the report's row, so get_report_status can say how
// far it got. Running it twice gives the same totals and the same progress: idempotent.
export async function readPage(params: ReportParams, period: { start: string; end: string }, afterOrderId: number, readBefore: number): Promise<PageResult> {
  const tenant = await resolveEnvelope(params.envelope);
  if (!tenant) return { kind: "refused", reason: REMOVED };
  return forTenant(
    tenant,
    async (db) => {
      const lines = await query(
        db,
        `WITH page AS (
           SELECT order_id, customer_id, order_date FROM orders
           WHERE org_id = $1 AND order_date BETWEEN $2::date AND $3::date AND order_id > $4
           ORDER BY order_id LIMIT $5
         )
         SELECT p.order_id, to_char(p.order_date, 'YYYY-MM') AS month, p.customer_id, c.name AS customer,
                i.product_id, pr.name AS product, coalesce(i.quantity, 0)::int AS units,
                coalesce(i.quantity * i.unit_price * 100, 0)::float8 AS cents
         FROM page AS p
         JOIN customers AS c ON c.org_id = $1 AND c.customer_id = p.customer_id
         LEFT JOIN order_items AS i ON i.org_id = $1 AND i.order_id = p.order_id
         LEFT JOIN products AS pr ON pr.org_id = $1 AND pr.product_id = i.product_id
         ORDER BY p.order_id`,
        [tenant.orgId, period.start, period.end, afterOrderId, ORDERS_PER_PAGE],
      );
      const totals: PageTotals = { orders: 0, units: 0, cents: 0, byMonth: {}, byProduct: {}, byCustomer: {} };
      const orders = new Set<number>();
      // Count each order once per month and customer, and once per product it contains.
      const seen = new Set<string>();
      let lastOrderId = afterOrderId;
      for (const l of lines) {
        const orderId = Number(l.order_id);
        const units = Number(l.units);
        const cents = Number(l.cents);
        const first = !orders.has(orderId);
        orders.add(orderId);
        lastOrderId = Math.max(lastOrderId, orderId);
        totals.units += units;
        totals.cents += cents;
        add(totals.byMonth, String(l.month), first ? 1 : 0, units, cents);
        add(totals.byCustomer, String(l.customer_id), first ? 1 : 0, units, cents, String(l.customer));
        if (l.product_id !== null) {
          const key = `${orderId}:${l.product_id}`;
          add(totals.byProduct, String(l.product_id), seen.has(key) ? 0 : 1, units, cents, String(l.product));
          seen.add(key);
        }
      }
      totals.orders = orders.size;
      await db.query(
        `UPDATE sales_reports SET stage = 'reading', orders_read = $3, updated_at = now()
         WHERE org_id = $1 AND report_id = $2 AND stage IN ('queued', 'reading')`,
        [tenant.orgId, params.reportId, readBefore + orders.size],
      );
      return { kind: "page", count: orders.size, lastOrderId, totals };
    },
    { write: true },
  );
}

// Step "save the report": stores the finished figures and moves the report to awaiting_approval.
// Saved under the report's own key, with "set", so a retry writes the very same row again.
export async function saveReport(params: ReportParams, figures: ReportFigures): Promise<{ kind: "saved" } | { kind: "refused"; reason: string }> {
  const tenant = await resolveEnvelope(params.envelope);
  if (!tenant) return { kind: "refused", reason: REMOVED };
  await forTenant(
    tenant,
    (db) =>
      db.query(
        `UPDATE sales_reports SET report = $3::jsonb, orders_read = $4, stage = 'awaiting_approval', updated_at = now()
         WHERE org_id = $1 AND report_id = $2 AND stage IN ('queued', 'reading')`,
        [tenant.orgId, params.reportId, JSON.stringify(figures), figures.orders],
      ),
    { write: true },
  );
  return { kind: "saved" };
}

type Published = { kind: "published" } | { kind: "refused"; reason: string };

// Step "check the approval and publish". AUTHORITY AT RUN TIME: the approval may have come days
// after the report was asked for, and roles change. So, right before publishing, re-check in the
// sign-in database that the person who asked is still a member AND the approver is still an admin,
// and that the approval matches the one approve_report recorded. If any check fails: refused.
export async function publishReport(params: ReportParams, approval: ApprovalPayload): Promise<Published> {
  const tenant = await resolveEnvelope(params.envelope);
  if (!tenant) return { kind: "refused", reason: REMOVED };
  if ((await currentRole(tenant.orgId, approval.approverId)) !== "admin") return { kind: "refused", reason: APPROVER_DEMOTED };
  return forTenant(
    tenant,
    async (db) => {
      const { rowCount } = await db.query(
        `UPDATE sales_reports SET stage = 'published', published_at = now(), updated_at = now()
         WHERE org_id = $1 AND report_id = $2 AND stage = 'approved' AND approved_by = $3`,
        [tenant.orgId, params.reportId, approval.approverId],
      );
      if (rowCount) return { kind: "published" } as const;
      // Already published by an earlier try of this same step (a retry): that's fine, same result.
      const [row] = await query(db, "SELECT stage, approved_by FROM sales_reports WHERE org_id = $1 AND report_id = $2", [tenant.orgId, params.reportId]);
      if (row?.stage === "published" && row.approved_by === approval.approverId) return { kind: "published" } as const;
      return { kind: "refused", reason: APPROVAL_MISMATCH } as const;
    },
    { write: true },
  );
}

// Ends a report early (refused, expired or failed), with the reason. It writes only the report's
// own row, in the envelope's own company, so it may run even after the person lost their rights:
// recording WHY the work stopped is not acting for them. A report that already ended is left alone.
export async function stopReport(envelope: TenantEnvelope, reportId: string, stage: "refused" | "expired" | "failed", reason: string): Promise<boolean> {
  const database = await tenantDatabase(envelope.orgId);
  const { rowCount } = await forTenant(
    { orgId: envelope.orgId, database },
    (db) =>
      db.query(
        `UPDATE sales_reports SET stage = $4, stop_reason = $5, updated_at = now()
         WHERE org_id = $1 AND report_id = $2 AND started_by = $3 AND stage <> ALL ($6::text[])`,
        [envelope.orgId, reportId, envelope.userId, stage, reason.slice(0, 300), FINAL],
      ),
    { write: true },
  );
  if (rowCount) console.warn(JSON.stringify({ event: `report_${stage}`, orgId: envelope.orgId, requestId: envelope.requestId, reportId, reason }));
  return Boolean(rowCount);
}

// ---------------------------------------------------------------------------
// The Workflow itself
// ---------------------------------------------------------------------------

export type RunOutcome = { status: "published" | "refused" | "expired" | "not_found"; reason?: string };

// Cloudflare calls run() when the instance starts, and AGAIN after any crash, redeploy or long wait.
// Each step.do() whose name already finished returns its SAVED result instead of running, so a
// replay skips straight to where the run left off. The step names must therefore come out the same
// every time: they depend only on saved results (the page number), never on the clock.
export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<RunOutcome> {
    const parsed = reportParamsSchema.safeParse(event.payload);
    if (!parsed.success) return { status: "not_found", reason: "The run was started without a valid report and envelope." };
    const params = parsed.data;
    const { envelope, reportId } = params;
    // Which step is running, so a failure can say where it happened. Set before each step, so on a
    // replay it ends up the same.
    let current = "check the request";

    const refuse = async (reason: string): Promise<RunOutcome> => {
      await step.do("record the refusal", STEP_RETRIES, () => stopReport(envelope, reportId, "refused", reason));
      return { status: "refused", reason };
    };

    try {
      const checked = await step.do(current, STEP_RETRIES, () => checkRequest(params));
      if (checked.kind === "not_found") return { status: "not_found" }; // a forged or mismatched envelope: touch nothing
      if (checked.kind === "refused") return await refuse(checked.reason);

      // Read the period's orders page by page. Each page is its own step, so a crash on page 7
      // resumes at page 7: pages 1 to 6 come back from their saved results.
      const pages: PageTotals[] = [];
      let after = 0;
      let read = 0;
      for (let page = 1; ; page++) {
        if (page > MAX_PAGES) throw new Error(`The period has more than ${MAX_PAGES * ORDERS_PER_PAGE} orders, the most one report reads.`);
        current = `read orders, page ${page}`;
        const result = await step.do(current, STEP_RETRIES, () => readPage(params, checked, after, read));
        if (result.kind === "refused") return await refuse(result.reason);
        if (result.count > 0) pages.push(result.totals);
        after = result.lastOrderId;
        read += result.count;
        if (result.count < ORDERS_PER_PAGE) break; // the last page
        current = `pause after page ${page}`;
        await step.sleep(current, PAUSE_BETWEEN_PAGES);
      }

      // Combine and save. "today" is taken INSIDE the step, so a replay reuses the saved answer.
      current = "save the report";
      const saved = await step.do(current, STEP_RETRIES, () =>
        saveReport(params, combinePages(pages, { start: checked.start, end: checked.end, currency: checked.currency, today: new Date().toISOString().slice(0, 10) })),
      );
      if (saved.kind === "refused") return await refuse(saved.reason);

      // Wait for a manager. The instance sleeps here, using no CPU and costing nothing, until
      // approve_report sends the event, or the timeout passes (then waitForEvent throws).
      current = "wait for a manager's approval";
      let approval: ApprovalPayload;
      try {
        const received = await step.waitForEvent<ApprovalPayload>(current, { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
        approval = approvalPayloadSchema.parse(received.payload);
      } catch {
        await step.do("record the expiry", STEP_RETRIES, () => stopReport(envelope, reportId, "expired", EXPIRED));
        return { status: "expired", reason: EXPIRED };
      }

      current = "check the approval and publish";
      const published = await step.do(current, STEP_RETRIES, () => publishReport(params, approval));
      if (published.kind === "refused") return await refuse(published.reason);
      console.log(JSON.stringify({ event: "report_published", orgId: envelope.orgId, requestId: envelope.requestId, reportId }));
      return { status: "published" };
    } catch (error) {
      // A step kept failing after its retries (the database was down, say). Record where, in plain
      // words the model can pass on, then let the run end as Errored (visible in the dashboard).
      const reason = `The step "${current}" kept failing after ${STEP_RETRIES.retries?.limit ?? 0} retries (a server or database problem), so the report stopped and nothing was published. Start a new report with start_sales_report.`;
      await step.do("record the failure", STEP_RETRIES, () => stopReport(envelope, reportId, "failed", reason));
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// Starting a report (start_sales_report)
// ---------------------------------------------------------------------------

export class ReportInputError extends Error {}

// The fiscal year that STARTS in `year`, with the company's fiscal-year start month: with July,
// 2025 means 1 July 2025 to 30 June 2026; with January, 2026 means 1 January to 31 December 2026.
export function fiscalPeriod(year: number, startMonth: number): { start: string; end: string; label: string } {
  const start = new Date(Date.UTC(year, startMonth - 1, 1));
  const end = new Date(Date.UTC(year + 1, startMonth - 1, 0)); // day 0 = the last day of the month before
  const label = startMonth === 1 ? `${year}` : `${year}-${String(year + 1).slice(2)}`;
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10), label };
}

// How the run is created. The tool uses the real Workflow; a test may pass its own.
export type CreateRun = (reportId: string, params: ReportParams) => Promise<void>;
export const createWorkflowRun: CreateRun = async (reportId, params) => {
  await env.SALES_REPORTS.create({ id: reportId, params });
};

export interface StartedReport {
  report_id: string;
  fiscal_year: string;
  period_start: string;
  period_end: string;
  already_running: boolean; // true: a report for this year was already in progress, and this is it
}

export async function startReport(tenant: TenantContext, year: number, create: CreateRun = createWorkflowRun): Promise<StartedReport> {
  const { settings } = await getSettings(tenant);
  const period = fiscalPeriod(year, settings.fiscal_year_start_month);
  const today = new Date().toISOString().slice(0, 10);
  if (period.start > today) {
    throw new ReportInputError(`Fiscal year ${period.label} starts on ${period.start}, which is still in the future. Choose a year that has started.`);
  }

  // A report for this year that is already in progress? Return it, unless its run has died.
  const existing = await inProgressReport(tenant, year);
  if (existing) {
    if (await runIsAlive(existing)) {
      return { report_id: existing, fiscal_year: period.label, period_start: period.start, period_end: period.end, already_running: true };
    }
    await stopReport(envelopeFor(tenant), existing, "failed", "The run behind this report stopped unexpectedly, so it was replaced by a new report.");
  }

  const reportId = crypto.randomUUID();
  const inserted = await forTenant(
    tenant,
    async (db) =>
      (
        await db.query(
          `INSERT INTO sales_reports (org_id, report_id, started_by, fiscal_year, period_start, period_end, currency)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (org_id, fiscal_year) WHERE stage IN ('queued', 'reading', 'awaiting_approval', 'approved') DO NOTHING`,
          [tenant.orgId, reportId, tenant.userId, year, period.start, period.end, settings.currency],
        )
      ).rowCount,
    { write: true },
  );
  if (!inserted) {
    // Someone started the same year at the same moment: theirs is the one in progress.
    const other = await inProgressReport(tenant, year);
    if (other) return { report_id: other, fiscal_year: period.label, period_start: period.start, period_end: period.end, already_running: true };
    throw new Error("The report could not be recorded");
  }

  try {
    await create(reportId, { envelope: envelopeFor(tenant), reportId });
  } catch (error) {
    // The Workflow refused to start. Mark the report failed, so its status never says "queued" for ever.
    await stopReport(envelopeFor(tenant), reportId, "failed", "The background job could not be started. Start the report again.").catch(() => undefined);
    throw error;
  }
  return { report_id: reportId, fiscal_year: period.label, period_start: period.start, period_end: period.end, already_running: false };
}

async function inProgressReport(tenant: TenantContext, year: number): Promise<string | null> {
  const [row] = await forTenant(tenant, (db) =>
    query(db, "SELECT report_id::text AS id FROM sales_reports WHERE org_id = $1 AND fiscal_year = $2 AND stage = ANY ($3::text[])", [
      tenant.orgId,
      year,
      IN_PROGRESS,
    ]),
  );
  return row ? String(row.id) : null;
}

// The run's own status, as the Workflow engine reports it, or null if it can't be found. (Cloudflare
// keeps a finished run's state for 3 days on the free plan, 7 on paid; after that only Neon's row remains,
// which is why the row, not the run, is the record.)
async function runStatus(reportId: string): Promise<InstanceStatus | null> {
  try {
    return await (await env.SALES_REPORTS.get(reportId)).status();
  } catch {
    return null;
  }
}

async function runIsAlive(reportId: string): Promise<boolean> {
  const status = await runStatus(reportId);
  return status !== null && !["errored", "terminated", "complete"].includes(status.status);
}

// ---------------------------------------------------------------------------
// The status (get_report_status)
// ---------------------------------------------------------------------------

export interface ReportStatus {
  report_id: string;
  fiscal_year: number;
  period_start: string;
  period_end: string;
  stage: Stage;
  finished: boolean; // published, refused, expired or failed: nothing more will happen
  run_status: string; // the Workflow engine's own word for the run: running, waiting, complete, errored...
  orders_read: number;
  started_by_you: boolean;
  approved_by_you: boolean | null; // null until someone approves
  approved_at: string | null;
  published_at: string | null;
  stop_reason: string | null;
  report: ReportFigures | null;
  started_at: string;
}

const TIME = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

// One report of the CALLER'S COMPANY. Any member can follow the company's year-end report. Another
// company's report is "not found", exactly like an ID that doesn't exist (row-level security and
// the org_id filter both hide it), and the Workflow is only asked about a report found here.
export async function reportStatus(tenant: TenantContext, reportId: string): Promise<ReportStatus | null> {
  const [row] = await forTenant(tenant, (db) =>
    query(
      db,
      `SELECT report_id::text, fiscal_year, to_char(period_start, 'YYYY-MM-DD') AS period_start, to_char(period_end, 'YYYY-MM-DD') AS period_end,
              stage, orders_read, started_by, approved_by, report::text AS report, stop_reason,
              ${TIME("approved_at")} AS approved_at, ${TIME("published_at")} AS published_at, ${TIME("created_at")} AS started_at
       FROM sales_reports WHERE org_id = $1 AND report_id = $2`,
      [tenant.orgId, reportId],
    ),
  );
  if (!row) return null;
  let stage = row.stage as Stage;
  let stopReason = row.stop_reason === null ? null : String(row.stop_reason);
  const run = await runStatus(reportId);
  // The row says "still working" but the run has died (for example it was terminated in the
  // dashboard): say so, rather than letting the model wait for ever.
  if (IN_PROGRESS.includes(stage) && run && (run.status === "errored" || run.status === "terminated")) {
    stage = "failed";
    stopReason = `The background run ${run.status === "terminated" ? "was stopped" : "failed"} while the report was at stage "${row.stage}". Nothing was published. Start a new report with start_sales_report.`;
  }
  return {
    report_id: String(row.report_id),
    fiscal_year: Number(row.fiscal_year),
    period_start: String(row.period_start),
    period_end: String(row.period_end),
    stage,
    finished: FINAL.includes(stage),
    run_status: run?.status ?? "unknown",
    orders_read: Number(row.orders_read),
    started_by_you: row.started_by === tenant.userId,
    approved_by_you: row.approved_by === null ? null : row.approved_by === tenant.userId,
    approved_at: row.approved_at === null ? null : String(row.approved_at),
    published_at: row.published_at === null ? null : String(row.published_at),
    stop_reason: stopReason,
    report: row.report === null ? null : (JSON.parse(String(row.report)) as ReportFigures),
    started_at: String(row.started_at),
  };
}

// The company's latest reports, newest first, for "how is my report doing?" without an ID.
export async function recentReports(tenant: TenantContext, limit = 5) {
  const rows = await forTenant(tenant, (db) =>
    query(
      db,
      `SELECT report_id::text, fiscal_year, stage, orders_read, ${TIME("created_at")} AS started_at
       FROM sales_reports WHERE org_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [tenant.orgId, limit],
    ),
  );
  return rows.map((r) => ({
    report_id: String(r.report_id),
    fiscal_year: Number(r.fiscal_year),
    stage: String(r.stage),
    orders_read: Number(r.orders_read),
    started_at: String(r.started_at),
  }));
}

// ---------------------------------------------------------------------------
// Approving (approve_report, admins only: the tool checks the role before calling this)
// ---------------------------------------------------------------------------

// How the approval event is delivered. The tool uses the real Workflow; the tests can hold the event
// back, to change someone's role between the approval and the publish step.
export type SendApproval = (reportId: string, payload: ApprovalPayload) => Promise<void>;
export const sendApprovalEvent: SendApproval = async (reportId, payload) => {
  await (await env.SALES_REPORTS.get(reportId)).sendEvent({ type: APPROVAL_EVENT, payload });
};

export type ApproveResult = { outcome: "approved" } | { outcome: "not_found" } | { outcome: "not_waiting"; stage: Stage; stop_reason: string | null };

export async function approveReport(tenant: TenantContext, reportId: string, send: SendApproval = sendApprovalEvent): Promise<ApproveResult> {
  // Record the approval first, and only for a report of THIS company that is waiting for one.
  // "stage = 'awaiting_approval'" also means two admins approving at once can't both succeed.
  const recorded = await forTenant(
    tenant,
    async (db) => {
      const { rowCount } = await db.query(
        `UPDATE sales_reports SET stage = 'approved', approved_by = $3, approved_at = now(), updated_at = now()
         WHERE org_id = $1 AND report_id = $2 AND stage = 'awaiting_approval'`,
        [tenant.orgId, reportId, tenant.userId],
      );
      if (rowCount) return null;
      const [row] = await query(db, "SELECT stage, stop_reason FROM sales_reports WHERE org_id = $1 AND report_id = $2", [tenant.orgId, reportId]);
      return row ? ({ outcome: "not_waiting", stage: row.stage as Stage, stop_reason: row.stop_reason === null ? null : String(row.stop_reason) } as const) : ({ outcome: "not_found" } as const);
    },
    { write: true },
  );
  if (recorded) return recorded;

  try {
    await send(reportId, { approverId: tenant.userId, requestId: tenant.requestId });
  } catch (error) {
    // The run couldn't be told. Undo the approval, so the report waits again and can be re-approved.
    await forTenant(
      tenant,
      (db) =>
        db.query(
          `UPDATE sales_reports SET stage = 'awaiting_approval', approved_by = NULL, approved_at = NULL, updated_at = now()
           WHERE org_id = $1 AND report_id = $2 AND stage = 'approved' AND approved_by = $3`,
          [tenant.orgId, reportId, tenant.userId],
        ),
      { write: true },
    ).catch(() => undefined);
    throw error;
  }
  console.log(JSON.stringify({ event: "report_approved", orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, reportId }));
  return { outcome: "approved" };
}
