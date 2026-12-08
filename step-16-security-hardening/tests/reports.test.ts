// Step 13's tests for the year-end sales report (Cloudflare Workflows):
//   1. the arithmetic, with no database: fiscal-year dates and adding pages together
//   2. the whole job through /mcp, exactly as Claude or ChatGPT would drive it: start, check until it
//      waits for approval, approve, check until it is published. The figures must match a direct
//      SQL total, and every page must be its own saved step.
//   3. retries and failures: a step that fails twice is retried and the report is still right; a
//      step that keeps failing ends the report as "failed", saying which step and what to do next;
//      nobody approving ends it as "expired"
//   4. authority at run time: the approver is demoted between approving and the publish step, or
//      the person who asked is removed before the run reads anything: nothing is published
//   5. roles and annotations: a member can ask for a report but gets a 403 when approving
//
// The tests use the Workflows test tools (introspectWorkflow) to skip the short pauses and retry
// waits, to make a step fail on purpose, and to make the approval wait time out at once.
import { env } from "cloudflare:workers";
import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  approveReport,
  combinePages,
  fiscalPeriod,
  ORDERS_PER_PAGE,
  reportStatus,
  sendApprovalEvent,
  startReport,
  type ApprovalPayload,
  type PageTotals,
} from "../src/reports";
import type { TenantContext } from "../src/tenant";
import { callMethod, callTool, connectAs, type Connected, type RpcReply } from "./oauth";
import { asOwner, deleteCompany, orgOf, seedCompany } from "./db";

const content = (reply: RpcReply) => reply.result!.structuredContent as Record<string, unknown>;
const text = (reply: RpcReply) => reply.result!.content![0].text;

// The sample data has orders from December 2025 to November 2026. The default fiscal year starts in
// July, so "2025" is 1 July 2025 to 30 June 2026: seven months of sample orders.
const YEAR = 2025;
const PERIOD = { start: "2025-07-01", end: "2026-06-30" };

function contextFor(person: Connected, orgId: string): TenantContext {
  return { orgId, userId: person.userId, role: "admin", tier: "shared", database: "HYPERDRIVE", clientId: "test", requestId: crypto.randomUUID() };
}

// The right answer, straight from the database as the owner, to compare the Workflow's figures with.
function expectedTotals(orgId: string) {
  return asOwner(async (db) => {
    const { rows } = await db.query(
      `SELECT count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units, sum(i.quantity * i.unit_price)::float8 AS revenue
       FROM orders AS o JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1 AND o.order_date BETWEEN $2 AND $3`,
      [orgId, PERIOD.start, PERIOD.end],
    );
    return rows[0] as { orders: number; units: number; revenue: number };
  });
}

// Asks get_report_status every quarter second until `done` says yes (at most 60 seconds).
async function waitForReport(token: string, reportId: string, done: (r: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
  for (let tries = 0; tries < 240; tries++) {
    const reply = await callTool(token, "get_report_status", { report_id: reportId });
    expect(reply.result!.isError, text(reply)).toBeFalsy();
    const report = content(reply).report as Record<string, unknown>;
    if (done(report)) return report;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("The report did not reach the expected stage within 60 seconds");
}
const atStage = (stage: string) => (r: Record<string, unknown>) => r.stage === stage || r.finished === true;

// Every test gets a fresh introspector, so each test's changes (no pauses, failing steps...) apply
// only to the runs that test starts.
let introspector: WorkflowIntrospector;
async function watchRuns(change: Parameters<WorkflowIntrospector["modifyAll"]>[0] = async (m) => m.disableSleeps()) {
  introspector = await introspectWorkflow(env.SALES_REPORTS);
  await introspector.modifyAll(change);
}
afterEach(async () => {
  await introspector?.dispose();
});

describe("1. the arithmetic (no database)", () => {
  it("works out the fiscal year from the company's start month", () => {
    expect(fiscalPeriod(2025, 7)).toEqual({ start: "2025-07-01", end: "2026-06-30", label: "2025-26" });
    expect(fiscalPeriod(2026, 1)).toEqual({ start: "2026-01-01", end: "2026-12-31", label: "2026" });
    expect(fiscalPeriod(2027, 3).end).toBe("2028-02-29"); // a leap year
  });

  it("adds pages together, lists every month (even empty ones) and ranks the top products", () => {
    const page = (orders: number, cents: number, month: string, product: string): PageTotals => ({
      orders,
      units: orders,
      cents,
      byMonth: { [month]: { orders, units: orders, cents } },
      byProduct: { [product]: { name: product, orders, units: orders, cents } },
      byCustomer: { c1: { name: "Lahore Traders", orders, units: orders, cents } },
    });
    const figures = combinePages([page(2, 1_000_10, "2025-07", "Rice"), page(1, 5_000_05, "2025-09", "Tea"), page(1, 10, "2025-07", "Rice")], {
      start: "2025-07-01",
      end: "2026-06-30",
      currency: "PKR",
      today: "2026-12-06",
    });
    expect(figures).toMatchObject({ orders: 4, revenue: 6000.25, complete_year: true, products_sold: 2, customers_buying: 1 });
    expect(figures.by_month).toHaveLength(12);
    expect(figures.by_month[0]).toEqual({ month: "2025-07", orders: 3, units: 3, revenue: 1000.2 });
    expect(figures.by_month[1]).toEqual({ month: "2025-08", orders: 0, units: 0, revenue: 0 });
    expect(figures.top_products.map((p) => p.product)).toEqual(["Tea", "Rice"]);
  });
});

describe("2. the whole job through /mcp: start, check, approve, published", () => {
  let admin: Connected;
  let orgId: string;
  beforeAll(async () => {
    admin = await connectAs("Mr. Hassan", "reports-admin@hassan-wholesale.example");
    orgId = orgOf(admin.token);
    await seedCompany(orgId);
  });
  afterAll(async () => {
    await deleteCompany(orgId);
  });

  it("answers at once with a report ID, reads the orders page by page, waits for approval, then publishes", async () => {
    await watchRuns();
    const reply = await callTool(admin.token, "start_sales_report", { year: YEAR });
    expect(reply.result!.isError, text(reply)).toBeFalsy();
    const started = content(reply);
    expect(started).toMatchObject({ fiscal_year: "2025-26", period_start: PERIOD.start, period_end: PERIOD.end, already_running: false });
    expect(text(reply)).toMatch(/get_report_status/);
    const reportId = String(started.report_id);

    // It stops and waits for a person: the figures are saved, nothing is published yet.
    const waiting = await waitForReport(admin.token, reportId, atStage("awaiting_approval"));
    expect(waiting).toMatchObject({ stage: "awaiting_approval", finished: false, published_at: null, started_by_you: true });
    const expected = await expectedTotals(orgId);
    const figures = waiting.report as Record<string, number>;
    expect(figures.orders).toBe(expected.orders);
    expect(figures.units).toBe(expected.units);
    expect(figures.revenue).toBeCloseTo(expected.revenue, 2);
    expect(waiting.orders_read).toBe(expected.orders);

    // Each page of 50 orders was its own saved step, and the run is now paused, waiting for the event.
    const [run] = await introspector.get();
    const pages = Math.floor(expected.orders / ORDERS_PER_PAGE) + 1;
    for (let page = 1; page <= pages; page++) {
      expect(await run.waitForStepResult({ name: `read orders, page ${page}` }), `page ${page}`).toMatchObject({ kind: "page" });
    }
    const statusText = text(await callTool(admin.token, "get_report_status", { report_id: reportId }));
    expect(statusText).toMatch(/WAITING FOR APPROVAL/);
    expect(statusText).toMatch(/Best month:/);

    // Asking again for the same year returns the same run instead of starting a second one.
    const again = content(await callTool(admin.token, "start_sales_report", { year: YEAR }));
    expect(again).toMatchObject({ report_id: reportId, already_running: true });

    // An admin approves: the run wakes up, re-checks the approver, and publishes.
    const approved = await callTool(admin.token, "approve_report", { report_id: reportId });
    expect(approved.result!.isError, text(approved)).toBeFalsy();
    expect(content(approved)).toEqual({ report_id: reportId, stage: "approved" });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "published" });
    const published = await waitForReport(admin.token, reportId, atStage("published"));
    expect(published).toMatchObject({ stage: "published", finished: true, approved_by_you: true, run_status: "complete" });
    expect(published.published_at).toEqual(expect.any(String));

    // Approving again changes nothing, and says why.
    const twice = await callTool(admin.token, "approve_report", { report_id: reportId });
    expect(twice.result!.isError).toBe(true);
    expect(text(twice)).toMatch(/already been published/);

    // Without an ID, the latest reports are listed.
    const recent = content(await callTool(admin.token, "get_report_status", {})).recent as { report_id: string }[];
    expect(recent[0].report_id).toBe(reportId);
  });

  it("refuses a year that hasn't started, and an unknown or malformed report ID, with clear errors", async () => {
    const future = await callTool(admin.token, "start_sales_report", { year: 2099 });
    expect(future.result!.isError).toBe(true);
    expect(text(future)).toMatch(/still in the future/);
    const unknown = await callTool(admin.token, "get_report_status", { report_id: crypto.randomUUID() });
    expect(unknown.result!.isError).toBe(true);
    expect(text(unknown)).toMatch(/No report with ID .* was found in your company/);
    const malformed = await callTool(admin.token, "get_report_status", { report_id: "report-1" });
    expect(malformed.result!.isError).toBe(true);
  });
});

describe("3. retries, failures and waiting too long", () => {
  let admin: Connected;
  let orgId: string;
  let tenant: TenantContext;
  beforeAll(async () => {
    admin = await connectAs("Mr. Hassan", "reports-retries@hassan-wholesale.example");
    orgId = orgOf(admin.token);
    tenant = contextFor(admin, orgId);
    await seedCompany(orgId);
  });
  afterAll(async () => {
    await deleteCompany(orgId);
  });

  it("a step that fails twice (say, a Neon timeout) is retried, and the report is still right", async () => {
    await watchRuns(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders, page 1" }, new Error("Neon timeout"), 2);
    });
    const { report_id } = await startReport(tenant, YEAR);
    const waiting = await waitForReport(admin.token, report_id, atStage("awaiting_approval"));
    expect(waiting.stage).toBe("awaiting_approval");
    expect((waiting.report as { orders: number }).orders).toBe((await expectedTotals(orgId)).orders);
    // Leave no report in progress for the next test (the expiry test uses the same year).
    const [run] = await introspector.get();
    await approveReport(tenant, report_id);
    await run.waitForStatus("complete");
  });

  it("a step that keeps failing ends the report as failed, naming the step and what to do next", async () => {
    await watchRuns(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders, page 2" }, new Error("Neon timeout")); // every try
    });
    const { report_id } = await startReport(tenant, YEAR);
    const [run] = await introspector.get();
    await run.waitForStatus("errored");
    const status = (await reportStatus(tenant, report_id))!;
    expect(status).toMatchObject({ stage: "failed", finished: true, published_at: null, report: null });
    expect(status.stop_reason).toMatch(/"read orders, page 2" kept failing after 3 retries/);
    expect(status.stop_reason).toMatch(/Start a new report with start_sales_report/);
    // The model gets the same plain reason, not a stack trace.
    const reply = text(await callTool(admin.token, "get_report_status", { report_id }));
    expect(reply).toMatch(/STOPPED \(failed\)/);
    expect(reply).not.toMatch(/Neon timeout|at .*\.ts/);
  });

  it("nobody approves in time: the report expires, unpublished", async () => {
    await watchRuns(async (m) => {
      await m.disableSleeps();
      await m.forceEventTimeout({ name: "wait for a manager's approval" });
    });
    const { report_id } = await startReport(tenant, YEAR);
    const [run] = await introspector.get();
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "expired" });
    const status = (await reportStatus(tenant, report_id))!;
    expect(status).toMatchObject({ stage: "expired", finished: true, published_at: null });
    expect(status.stop_reason).toMatch(/Nobody approved this report within 7 days/);
    expect(status.report).not.toBeNull(); // the figures are kept, so nobody has to rebuild them to look
  });
});

describe("4. authority at run time", () => {
  const cleanUp: string[] = [];
  afterAll(async () => {
    for (const orgId of cleanUp) await deleteCompany(orgId);
  });

  it("the approver is demoted between approving and the publish step: the report is not published", async () => {
    const admin = await connectAs("Approver", "reports-demoted@hassan-wholesale.example");
    const orgId = orgOf(admin.token);
    cleanUp.push(orgId);
    await seedCompany(orgId);
    const tenant = contextFor(admin, orgId);
    await watchRuns();
    const { report_id } = await startReport(tenant, YEAR);
    await waitForReport(admin.token, report_id, atStage("awaiting_approval"));

    // approve_report records the approval (the person IS an admin now), but the event is held back...
    let held: ApprovalPayload | undefined;
    expect(await approveReport(tenant, report_id, async (_id, payload) => void (held = payload))).toEqual({ outcome: "approved" });
    // ...while they are demoted from admin, as an owner might do in the meantime...
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(orgId, admin.userId).run();
    // ...and only then does the event reach the run.
    await sendApprovalEvent(report_id, held!);

    const [run] = await introspector.get();
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "refused" });
    const status = (await reportStatus(tenant, report_id))!;
    expect(status).toMatchObject({ stage: "refused", finished: true, published_at: null });
    expect(status.stop_reason).toMatch(/no longer a company admin, so it was not published/);
  });

  it("the person who asked is removed before the run starts reading: nothing is read or saved", async () => {
    const person = await connectAs("Asker", "reports-removed@hassan-wholesale.example");
    const orgId = orgOf(person.token);
    cleanUp.push(orgId);
    await seedCompany(orgId);
    const tenant = contextFor(person, orgId);
    await watchRuns();
    // Removed from the company (as remove_member does) right before the run's first step.
    await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(orgId, person.userId).run();
    const { report_id } = await startReport(tenant, YEAR);
    const [run] = await introspector.get();
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "refused" });
    const row = await asOwner(async (db) => (await db.query("SELECT stage, orders_read, report, stop_reason FROM sales_reports WHERE org_id = $1 AND report_id = $2", [orgId, report_id])).rows[0]);
    expect(row).toMatchObject({ stage: "refused", orders_read: 0, report: null });
    expect(row.stop_reason).toMatch(/no longer a member of the company/);
  });
});

describe("5. roles and annotations", () => {
  let member: Connected;
  let memberOrg: string;
  beforeAll(async () => {
    member = await connectAs("Clerk", "reports-clerk@hassan-wholesale.example");
    memberOrg = orgOf(member.token);
    await seedCompany(memberOrg);
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(memberOrg, member.userId).run();
  });
  afterAll(async () => {
    await deleteCompany(memberOrg);
  });

  it("a member may ask for a report and follow it, but approving gets a 403 and changes nothing", async () => {
    await watchRuns();
    const started = await callTool(member.token, "start_sales_report", { year: YEAR });
    expect(started.result!.isError, text(started)).toBeFalsy();
    const reportId = String(content(started).report_id);
    await waitForReport(member.token, reportId, atStage("awaiting_approval"));
    const reply = await callTool(member.token, "approve_report", { report_id: reportId });
    expect(reply.result!.isError).toBe(true);
    expect(text(reply)).toMatch(/Forbidden \(403\): only company admins can approve year-end reports/);
    expect((content(await callTool(member.token, "get_report_status", { report_id: reportId })).report as { stage: string }).stage).toBe("awaiting_approval");
  });

  it("sets the right annotations on the report tools", async () => {
    const tools = (await callMethod(member.token, "tools/list", {})).result!.tools as { name: string; annotations?: Record<string, boolean> }[];
    const byName = new Map(tools.map((t) => [t.name, t.annotations ?? {}]));
    expect(byName.get("start_sales_report")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(byName.get("get_report_status")).toMatchObject({ readOnlyHint: true });
    expect(byName.get("approve_report")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
  });
});
