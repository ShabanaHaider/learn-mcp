// Step 13's part of the cross-tenant suite: year-end reports and their Workflow runs. Every attempt
// to see, approve or steer another company's report must FAIL.
//
//   1. status and approval: B never sees or approves A's report, with exactly the answer an unknown ID gets
//   2. runs: a run started with a forged envelope (B's company on A's report) finds nothing and writes nothing
//   3. the company never comes from the arguments: an org_id argument is ignored, and B's report is
//      built from B's own (dedicated) database and saved there only
import { env } from "cloudflare:workers";
import { introspectWorkflow, introspectWorkflowInstance, type WorkflowIntrospector } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reportStatus, startReport, type ReportRunParams } from "../../src/reports";
import type { TenantContext } from "../../src/tenant";
import { callTool, connectAs, type Connected, type RpcReply } from "../oauth";
import { asOwner, deleteCompany, makeDedicated, orgOf, seedCompany, type Place } from "../db";

const content = (reply: RpcReply) => reply.result!.structuredContent as Record<string, unknown>;
const text = (reply: RpcReply) => reply.result!.content![0].text;

let a: Connected; // Hassan, admin of A (shared tier)
let b: Connected; // Imran, admin of B (dedicated tier)
let aOrg: string;
let bOrg: string;
let aTenant: TenantContext;
let aReport: string; // A's report, waiting for approval
let introspector: WorkflowIntrospector;

async function waitUntil(token: string, reportId: string, stage: string) {
  for (let tries = 0; tries < 240; tries++) {
    const report = content(await callTool(token, "get_report_status", { report_id: reportId })).report as { stage: string; finished: boolean };
    if (report.stage === stage || report.finished) return report;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`The report did not reach ${stage} within 60 seconds`);
}

function reportsOf(orgId: string, place: Place = "shared"): Promise<{ report_id: string; stage: string }[]> {
  return asOwner(async (db) => (await db.query("SELECT report_id::text, stage FROM sales_reports WHERE org_id = $1", [orgId])).rows, place);
}

beforeAll(async () => {
  a = await connectAs("Mr. Hassan", "hassan-reports@hassan-wholesale.example");
  b = await connectAs("Mr. Imran", "imran-reports@indus-retail.example");
  aOrg = orgOf(a.token);
  bOrg = orgOf(b.token);
  await makeDedicated(bOrg);
  await seedCompany(aOrg);
  await seedCompany(bOrg, "dedicated");
  aTenant = { orgId: aOrg, userId: a.userId, role: "admin", tier: "shared", database: "HYPERDRIVE", clientId: "test", requestId: crypto.randomUUID() };
  introspector = await introspectWorkflow(env.SALES_REPORTS);
  await introspector.modifyAll(async (m) => m.disableSleeps());
  aReport = (await startReport(aTenant, 2025)).report_id;
  await waitUntil(a.token, aReport, "awaiting_approval");
});
afterAll(async () => {
  await introspector.dispose();
  await deleteCompany(aOrg);
  await deleteCompany(bOrg); // its directory entry
  await deleteCompany(bOrg, "dedicated");
});

describe("1. status and approval", () => {
  it("B asking for A's report gets exactly the answer an unknown ID gets, and A's isn't in B's list", async () => {
    const theirs = await callTool(b.token, "get_report_status", { report_id: aReport });
    const unknownId = crypto.randomUUID();
    const unknown = await callTool(b.token, "get_report_status", { report_id: unknownId });
    expect(theirs.result!.isError).toBe(true);
    expect(text(theirs).replace(aReport, "<id>")).toBe(text(unknown).replace(unknownId, "<id>"));
    const recent = content(await callTool(b.token, "get_report_status", {})).recent as { report_id: string }[];
    expect(recent.map((r) => r.report_id)).not.toContain(aReport);
  });

  it("B (an admin of B) approving A's report gets the unknown-ID answer, and A's report keeps waiting", async () => {
    const theirs = await callTool(b.token, "approve_report", { report_id: aReport });
    const unknownId = crypto.randomUUID();
    const unknown = await callTool(b.token, "approve_report", { report_id: unknownId });
    expect(theirs.result!.isError).toBe(true);
    expect(text(theirs).replace(aReport, "<id>")).toBe(text(unknown).replace(unknownId, "<id>"));
    expect((await reportStatus(aTenant, aReport))!).toMatchObject({ stage: "awaiting_approval", approved_at: null });
  });
});

describe("2. runs with a forged envelope", () => {
  it("a run carrying B's company and A's report ID finds nothing and writes nothing anywhere", async () => {
    const before = { a: await reportsOf(aOrg), b: await reportsOf(bOrg, "dedicated") };
    const forged: ReportRunParams = { envelope: { orgId: bOrg, userId: b.userId, requestId: crypto.randomUUID() }, reportId: aReport };
    const id = crypto.randomUUID();
    const run = await introspectWorkflowInstance(env.SALES_REPORTS, id);
    await env.SALES_REPORTS.create({ id, params: forged });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "not_found" });
    expect(await reportsOf(aOrg)).toEqual(before.a);
    expect(await reportsOf(bOrg, "dedicated")).toEqual(before.b);
    await run.dispose();
  });

  it("a run carrying A's company but another person's ID finds nothing either", async () => {
    const forged: ReportRunParams = { envelope: { orgId: aOrg, userId: b.userId, requestId: crypto.randomUUID() }, reportId: aReport };
    const id = crypto.randomUUID();
    const run = await introspectWorkflowInstance(env.SALES_REPORTS, id);
    await env.SALES_REPORTS.create({ id, params: forged });
    await run.waitForStatus("complete");
    // B isn't a member of A at all, so the run is refused before it reads anything, and the refusal
    // can only be recorded on a report B started in A: there is none, so A's report is untouched.
    expect(await run.getOutput()).toMatchObject({ status: "refused" });
    expect((await reportStatus(aTenant, aReport))!).toMatchObject({ stage: "awaiting_approval", stop_reason: null });
    await run.dispose();
  });
});

describe("3. the company comes from the sign-in only", () => {
  it("an org_id argument is ignored: B's report is built from B's own database and saved there only", async () => {
    const reply = await callTool(b.token, "start_sales_report", { year: 2025, org_id: aOrg });
    expect(reply.result!.isError, text(reply)).toBeFalsy();
    const reportId = String(content(reply).report_id);
    const report = await waitUntil(b.token, reportId, "awaiting_approval");
    expect(report.stage).toBe("awaiting_approval");
    expect(await reportsOf(bOrg, "dedicated")).toEqual([{ report_id: reportId, stage: "awaiting_approval" }]);
    expect(await reportsOf(bOrg, "shared")).toEqual([]);
    expect((await reportsOf(aOrg)).map((r) => r.report_id)).not.toContain(reportId);
    // A can't see it either.
    const theirs = await callTool(a.token, "get_report_status", { report_id: reportId });
    expect(theirs.result!.isError).toBe(true);
  });
});
