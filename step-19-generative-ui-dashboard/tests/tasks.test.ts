// Step 14's tests for the MCP Tasks extension in front of the year-end report Workflow:
//   1. the pure parts, with no database: periods of months, and how a report's stage becomes a task
//   2. the protocol: server/discover declares the extension, and a client that did NOT declare it never
//      gets a task (the fallback: a report_id, and a long period needs confirm_long_period first)
//   3. the whole task through /mcp, as Claude would drive it: tools/call answers with a task handle,
//      tasks/get shows real progress and then the finished report as the result
//   4. input_required: an 18-month report asks first (an elicitation form in inputRequests); yes runs
//      it (tasks/update), no cancels it; answers to unknown keys are ignored
//   5. cancelling: tasks/cancel marks the report cancelled AND terminates its Workflow run; a finished
//      task is left as it is
//   6. authority at run time: the person is removed while the task waits for their answer, and the
//      task is cancelled instead of going on
import { env } from "cloudflare:workers";
import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  answerSizeQuestion,
  periodFromMonths,
  REMOVED_WHILE_WAITING,
  reportStatus,
  sendAnswerEvent,
  type AnswerPayload,
  type ReportStatus,
} from "../src/reports";
import { createTaskResult, SIZE_QUESTION, taskFromReport } from "../src/tasks";
import type { TenantContext } from "../src/tenant";
import { callMethod, callTool, callToolWithTasks, connectAs, mcpRequest, taskMethod, TASKS_EXTENSION, type Connected, type RpcReply } from "./oauth";
import { asOwner, deleteCompany, orgOf, seedCompany } from "./db";

type Task = Record<string, unknown> & { taskId: string; status: string; statusMessage?: string };
const content = (reply: RpcReply) => reply.result!.structuredContent as Record<string, unknown>;
const text = (reply: RpcReply) => reply.result!.content![0].text;

// The sample data has orders from December 2025 to November 2026.
const FISCAL_YEAR = 2025; // 1 July 2025 to 30 June 2026 (the default July start)
const LONG = { from_month: "2025-06", to_month: "2026-11" }; // 18 months: more than 12, so it asks first
const LONG_PERIOD = { start: "2025-06-01", end: "2026-11-30" };

function contextFor(person: Connected, orgId: string): TenantContext {
  return { orgId, userId: person.userId, role: "admin", tier: "shared", database: "HYPERDRIVE", clientId: "test", requestId: crypto.randomUUID() };
}

function ordersIn(orgId: string, start: string, end: string): Promise<number> {
  return asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date BETWEEN $2 AND $3", [orgId, start, end])).rows[0].n);
}

function rowOf(orgId: string, reportId: string) {
  return asOwner(
    async (db) =>
      (
        await db.query(
          "SELECT stage, orders_read, orders_total, report, stop_reason, cancelled_by, size_confirmed FROM sales_reports WHERE org_id = $1 AND report_id = $2",
          [orgId, reportId],
        )
      ).rows[0],
  );
}

// Asks tasks/get every quarter second until `done` says yes (at most 60 seconds). Every answer must be
// a task, never a JSON-RPC error.
async function pollTask(token: string, taskId: string, done: (t: Task) => boolean): Promise<Task> {
  for (let tries = 0; tries < 240; tries++) {
    const reply = await taskMethod(token, "tasks/get", { taskId });
    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
    const task = reply.result as unknown as Task;
    if (done(task)) return task;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("The task did not reach the expected status within 60 seconds");
}
const isStatus = (...statuses: string[]) => (t: Task) => statuses.includes(t.status);
const terminal = isStatus("completed", "failed", "cancelled");

// Starts an 18-month report as a task and waits until it asks its question.
async function startLongTask(person: Connected): Promise<Task> {
  const reply = await callToolWithTasks(person.token, "generate_sales_report", LONG);
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  expect(reply.result!.resultType).toBe("task");
  return pollTask(person.token, String(reply.result!.taskId), isStatus("input_required", "completed", "failed", "cancelled"));
}

let introspector: WorkflowIntrospector;
async function watchRuns() {
  introspector = await introspectWorkflow(env.SALES_REPORTS);
  await introspector.modifyAll(async (m) => m.disableSleeps());
}
afterEach(async () => {
  await introspector?.dispose();
});

describe("1. the pure parts (no database)", () => {
  it("works out a run of months, and refuses a backwards or too-long one", () => {
    expect(periodFromMonths("2025-06", "2026-11")).toMatchObject({ start: "2025-06-01", end: "2026-11-30", months: 18, label: "Jun 2025 to Nov 2026" });
    expect(periodFromMonths("2026-02", "2026-02")).toMatchObject({ start: "2026-02-01", end: "2026-02-28", months: 1 });
    expect(() => periodFromMonths("2026-05", "2026-01")).toThrow(/is after to_month/);
    expect(() => periodFromMonths("2023-01", "2026-12")).toThrow(/at most 24/);
  });

  const status = (over: Partial<ReportStatus>): ReportStatus => ({
    report_id: "00000000-0000-4000-8000-000000000001",
    fiscal_year: 2025,
    label: "Jun 2025 to Nov 2026",
    months: 18,
    period_start: "2025-06-01",
    period_end: "2026-11-30",
    stage: "reading",
    finished: false,
    run_status: "running",
    orders_read: 150,
    orders_total: 380,
    size_confirmed: null,
    started_by_you: true,
    approved_by_you: null,
    approved_at: null,
    published_at: null,
    stop_reason: null,
    report: null,
    started_at: "2026-12-06T10:00:00Z",
    updated_at: "2026-12-06T10:01:00Z",
    ...over,
  });

  it("maps each stage to a task status, with real progress, the question, the reason or the error", () => {
    expect(taskFromReport(status({}))).toMatchObject({ status: "working", statusMessage: "Reading orders: 150 of 380 (39%).", pollIntervalMs: 3000, ttlMs: null });
    const asking = taskFromReport(status({ stage: "awaiting_confirmation" }));
    expect(asking).toMatchObject({ status: "input_required", inputRequests: { [SIZE_QUESTION]: { method: "elicitation/create", params: { mode: "form" } } } });
    // Once answered, the question is no longer outstanding: the task is working while the run checks it.
    expect(taskFromReport(status({ stage: "awaiting_confirmation", size_confirmed: true })).status).toBe("working");
    expect(taskFromReport(status({ stage: "cancelled", finished: true, stop_reason: "You cancelled this report." }))).toMatchObject({
      status: "cancelled",
      statusMessage: "You cancelled this report.",
    });
    expect(taskFromReport(status({ stage: "failed", finished: true, stop_reason: "The step kept failing." }))).toMatchObject({
      status: "failed",
      error: { code: -32603, message: "The step kept failing." },
    });
    const figures = { orders: 1 } as unknown as ReportStatus["report"];
    // The figures are saved: completed, whatever the approval does later (a completed task never changes).
    for (const stage of ["awaiting_approval", "published", "refused", "expired"] as const) {
      expect(taskFromReport(status({ stage, report: figures })).status, stage).toBe("completed");
    }
  });

  it("a task handle is the Task itself with resultType task, and never carries a result", () => {
    const handle = createTaskResult(status({ stage: "queued", orders_read: 0, orders_total: null }));
    expect(handle).toMatchObject({ resultType: "task", taskId: "00000000-0000-4000-8000-000000000001", status: "working" });
    expect(handle).not.toHaveProperty("result");
    expect(handle).not.toHaveProperty("inputRequests");
  });
});

describe("2. the protocol: declared, and never forced on a client that didn't ask", () => {
  let person: Connected;
  let orgId: string;
  beforeAll(async () => {
    person = await connectAs("Mr. Hassan", "tasks-protocol@hassan-wholesale.example");
    orgId = orgOf(person.token);
    await seedCompany(orgId);
  });
  afterAll(async () => {
    await deleteCompany(orgId);
  });

  it("server/discover declares the Tasks extension", async () => {
    const reply = await callMethod(person.token, "server/discover", {});
    expect((reply.result!.capabilities as { extensions: Record<string, unknown> }).extensions).toHaveProperty(TASKS_EXTENSION);
  });

  it("without the extension, generate_sales_report answers the step 13 way: a report_id, then get_report_status", async () => {
    await watchRuns();
    const reply = await callTool(person.token, "generate_sales_report", { year: FISCAL_YEAR });
    expect(reply.result!.isError, text(reply)).toBeFalsy();
    expect(reply.result!.resultType).toBe("complete");
    expect(reply.result).not.toHaveProperty("taskId");
    expect(content(reply)).toMatchObject({ fiscal_year: "fiscal year 2025-26", period_start: "2025-07-01", period_end: "2026-06-30" });
    expect(text(reply)).toMatch(/get_report_status/);
    // The tool points to the TaskStatus screen.
    const tools = (await callMethod(person.token, "tools/list", {})).result!.tools as { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
    expect(tools.find((t) => t.name === "generate_sales_report")?._meta?.ui?.resourceUri).toBe("ui://stockroom/task-status.html");
  });

  it("without the extension, a long period needs the user's yes first (the plain two-call fallback), and then never pauses", async () => {
    await watchRuns();
    const first = await callTool(person.token, "generate_sales_report", LONG);
    expect(first.result!.isError).toBe(true);
    expect(text(first)).toMatch(/covers 18 months.*Nothing was started.*confirm_long_period true/s);
    const second = await callTool(person.token, "generate_sales_report", { ...LONG, confirm_long_period: true });
    expect(second.result!.isError, text(second)).toBeFalsy();
    const reportId = String(content(second).report_id);
    const [run] = await introspector.get();
    await run.waitForStepResult({ name: "save the report" });
    const row = await rowOf(orgId, reportId);
    expect(row).toMatchObject({ stage: "awaiting_approval", size_confirmed: null }); // never asked
    expect(row.orders_total).toBe(await ordersIn(orgId, LONG_PERIOD.start, LONG_PERIOD.end));
  });

  it("refuses a bad period with a clear error, and no task", async () => {
    for (const args of [{}, { year: 2025, from_month: "2025-01", to_month: "2025-03" }, { from_month: "2025-01" }, { from_month: "2023-01", to_month: "2026-12" }]) {
      const reply = await callToolWithTasks(person.token, "generate_sales_report", args);
      expect(reply.result!.isError, JSON.stringify(args)).toBe(true);
      expect(reply.result!.resultType).toBe("complete");
    }
  });
});

describe("3. the whole task through /mcp: a task handle, progress, then the report as the result", () => {
  let person: Connected;
  let orgId: string;
  beforeAll(async () => {
    person = await connectAs("Mr. Hassan", "tasks-flow@hassan-wholesale.example");
    orgId = orgOf(person.token);
    await seedCompany(orgId);
  });
  afterAll(async () => {
    await deleteCompany(orgId);
  });

  it("answers at once with a task handle whose taskId is the report and the Workflow run, then completes with the report", async () => {
    await watchRuns();
    const reply = await callToolWithTasks(person.token, "generate_sales_report", { year: FISCAL_YEAR });
    expect(reply.error).toBeUndefined();
    const handle = reply.result!;
    expect(handle).toMatchObject({ resultType: "task", status: "working", ttlMs: null, pollIntervalMs: 3000 });
    expect(String(handle.taskId)).toMatch(/^[0-9a-f-]{36}$/);
    expect(handle.createdAt).toEqual(expect.any(String));
    const taskId = String(handle.taskId);
    // The task was durably created before the answer: tasks/get finds it straight away.
    expect((await taskMethod(person.token, "tasks/get", { taskId })).result).toMatchObject({ resultType: "complete", taskId });

    const done = await pollTask(person.token, taskId, terminal);
    expect(done.status).toBe("completed");
    const result = done.result as { content: { type: string; text: string }[]; structuredContent: { report: Record<string, unknown> } };
    expect(result.content[0].text).toMatch(/READY, WAITING FOR APPROVAL/);
    const report = result.structuredContent.report;
    const expected = await ordersIn(orgId, "2025-07-01", "2026-06-30");
    expect(report).toMatchObject({ report_id: taskId, stage: "awaiting_approval", orders_total: expected, orders_read: expected });
    expect((report.report as { orders: number }).orders).toBe(expected);

    // The same report is what the step 13 fallback tools see, and approving it still works as in step 13.
    expect((content(await callTool(person.token, "get_report_status", { report_id: taskId })).report as { stage: string }).stage).toBe("awaiting_approval");
    const approved = await callTool(person.token, "approve_report", { report_id: taskId });
    expect(approved.result!.isError, text(approved)).toBeFalsy();
    const [run] = await introspector.get();
    await run.waitForStatus("complete");
    // A completed task never changes: still completed, now with the published report inside.
    const after = (await taskMethod(person.token, "tasks/get", { taskId })).result as unknown as Task;
    expect(after.status).toBe("completed");
  });

  it("shows real progress while it reads: 'Reading orders: N of TOTAL'", async () => {
    await watchRuns();
    const handle = (await callToolWithTasks(person.token, "generate_sales_report", { from_month: "2025-12", to_month: "2026-11" })).result!;
    const messages = new Set<string>();
    await pollTask(person.token, String(handle.taskId), (t) => {
      if (t.statusMessage) messages.add(t.statusMessage);
      return terminal(t);
    });
    // Each message is either the start, or real progress out of the counted total (never a guess).
    for (const m of messages) expect(m).toMatch(/^(Queued|Reading orders: \d+ (of \d+ \(\d+%\)|read so far)|The report is built)/);
  });

  it("an unknown or malformed task ID gets a JSON-RPC error, not a task", async () => {
    for (const taskId of [crypto.randomUUID(), "not-a-task"]) {
      for (const method of ["tasks/get", "tasks/update", "tasks/cancel"] as const) {
        const reply = await taskMethod(person.token, method, { taskId, inputResponses: {} });
        expect(reply.error, `${method} ${taskId}`).toMatchObject({ code: -32602, message: expect.stringMatching(/Task not found/) });
      }
    }
  });
});

describe("4. input_required: an 18-month report asks first", () => {
  let person: Connected;
  let orgId: string;
  beforeAll(async () => {
    person = await connectAs("Mr. Hassan", "tasks-confirm@hassan-wholesale.example");
    orgId = orgOf(person.token);
    await seedCompany(orgId);
  });
  afterAll(async () => {
    await deleteCompany(orgId);
  });

  it("asks with an elicitation form; YES (tasks/update) runs it to completion", async () => {
    await watchRuns();
    const asking = await startLongTask(person);
    expect(asking.status).toBe("input_required");
    const question = (asking.inputRequests as Record<string, { method: string; params: Record<string, unknown> }>)[SIZE_QUESTION];
    expect(question.method).toBe("elicitation/create");
    expect(question.params).toMatchObject({ mode: "form", requestedSchema: { type: "object", required: ["confirm"] } });
    expect(String(question.params.message)).toMatch(/covers 18 months/);
    // Nothing has been read while it waits.
    expect(await rowOf(orgId, asking.taskId)).toMatchObject({ stage: "awaiting_confirmation", orders_read: 0, report: null });

    // An answer to a key that was never asked is ignored (the spec), and changes nothing.
    expect((await taskMethod(person.token, "tasks/update", { taskId: asking.taskId, inputResponses: { something_else: { action: "accept" } } })).error).toBeUndefined();
    expect(((await taskMethod(person.token, "tasks/get", { taskId: asking.taskId })).result as unknown as Task).status).toBe("input_required");

    const ack = await taskMethod(person.token, "tasks/update", {
      taskId: asking.taskId,
      inputResponses: { [SIZE_QUESTION]: { action: "accept", content: { confirm: true } } },
    });
    expect(ack.error).toBeUndefined();
    expect(ack.result).toMatchObject({ resultType: "complete" });
    const done = await pollTask(person.token, asking.taskId, terminal);
    expect(done.status).toBe("completed");
    const report = (done.result as { structuredContent: { report: Record<string, unknown> } }).structuredContent.report;
    expect(report).toMatchObject({ months: 18, size_confirmed: true, period_start: LONG_PERIOD.start, period_end: LONG_PERIOD.end });
    expect(report.orders_read).toBe(await ordersIn(orgId, LONG_PERIOD.start, LONG_PERIOD.end));
  });

  it("NO cancels it, says why, and reads nothing", async () => {
    await watchRuns();
    const asking = await startLongTask(person);
    await taskMethod(person.token, "tasks/update", { taskId: asking.taskId, inputResponses: { [SIZE_QUESTION]: { action: "decline" } } });
    const done = await pollTask(person.token, asking.taskId, terminal);
    expect(done).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/chose not to run/) });
    expect(await rowOf(orgId, asking.taskId)).toMatchObject({ stage: "cancelled", orders_read: 0, report: null, cancelled_by: person.userId, size_confirmed: false });
    const [run] = await introspector.get();
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "cancelled" });
  });

  it("nobody answering within the time allowed cancels it", async () => {
    introspector = await introspectWorkflow(env.SALES_REPORTS);
    await introspector.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.forceEventTimeout({ name: "wait for the person's answer" });
    });
    const reply = await callToolWithTasks(person.token, "generate_sales_report", LONG);
    const done = await pollTask(person.token, String(reply.result!.taskId), terminal);
    expect(done).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/Nobody answered/) });
  });
});

describe("5. cancelling stops the Workflow run", () => {
  let person: Connected;
  let orgId: string;
  beforeAll(async () => {
    person = await connectAs("Mr. Hassan", "tasks-cancel@hassan-wholesale.example");
    orgId = orgOf(person.token);
    await seedCompany(orgId);
  });
  afterAll(async () => {
    await deleteCompany(orgId);
  });

  it("tasks/cancel marks the report cancelled and TERMINATES its run; nothing is read or saved", async () => {
    await watchRuns();
    const asking = await startLongTask(person);
    const ack = await taskMethod(person.token, "tasks/cancel", { taskId: asking.taskId });
    expect(ack.error).toBeUndefined();
    expect(ack.result).toMatchObject({ resultType: "complete" });
    const [run] = await introspector.get();
    await run.waitForStatus("terminated");
    expect(await (await env.SALES_REPORTS.get(asking.taskId)).status()).toMatchObject({ status: "terminated" });
    const task = ((await taskMethod(person.token, "tasks/get", { taskId: asking.taskId })).result as unknown) as Task;
    expect(task).toMatchObject({ status: "cancelled", statusMessage: "You cancelled this report." });
    expect(await rowOf(orgId, asking.taskId)).toMatchObject({ stage: "cancelled", cancelled_by: person.userId, orders_read: 0, report: null });

    // Answering after the cancel is ignored: the run is gone and the task stays cancelled.
    await taskMethod(person.token, "tasks/update", { taskId: asking.taskId, inputResponses: { [SIZE_QUESTION]: { action: "accept", content: { confirm: true } } } });
    expect(((await taskMethod(person.token, "tasks/get", { taskId: asking.taskId })).result as unknown as Task).status).toBe("cancelled");
  });

  it("cancelling a COMPLETED task is acknowledged but changes nothing; cancel_sales_report can still withdraw it before approval", async () => {
    await watchRuns();
    const handle = (await callToolWithTasks(person.token, "generate_sales_report", { year: FISCAL_YEAR })).result!;
    const taskId = String(handle.taskId);
    await pollTask(person.token, taskId, terminal);
    expect((await taskMethod(person.token, "tasks/cancel", { taskId })).error).toBeUndefined();
    expect(((await taskMethod(person.token, "tasks/get", { taskId })).result as unknown as Task).status).toBe("completed");
    expect((await rowOf(orgId, taskId)).stage).toBe("awaiting_approval");

    // The fallback tool withdraws a report that waits for approval, and stops its run.
    const withdrawn = await callTool(person.token, "cancel_sales_report", { report_id: taskId });
    expect(withdrawn.result!.isError, text(withdrawn)).toBeFalsy();
    const [run] = await introspector.get();
    await run.waitForStatus("terminated");
    expect((content(await callTool(person.token, "get_report_status", { report_id: taskId })).report as { stage: string }).stage).toBe("cancelled");
    const twice = await callTool(person.token, "cancel_sales_report", { report_id: taskId });
    expect(twice.result!.isError).toBe(true);
    expect(text(twice)).toMatch(/already cancelled/);
  });

  it("sets the right annotations on the new tools", async () => {
    const tools = (await callMethod(person.token, "tools/list", {})).result!.tools as { name: string; annotations?: Record<string, boolean> }[];
    const byName = new Map(tools.map((t) => [t.name, t.annotations ?? {}]));
    expect(byName.get("generate_sales_report")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(byName.get("cancel_sales_report")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  });
});

describe("6. authority at run time: removed while the task waits for their answer", () => {
  const cleanUp: string[] = [];
  afterAll(async () => {
    for (const orgId of cleanUp) await deleteCompany(orgId);
  });

  it("their yes was on its way when they were removed: the run re-checks, and the task is cancelled instead of continuing", async () => {
    const person = await connectAs("Asker", "tasks-removed-answer@hassan-wholesale.example");
    const orgId = orgOf(person.token);
    cleanUp.push(orgId);
    await seedCompany(orgId);
    const tenant = contextFor(person, orgId);
    await watchRuns();
    const asking = await startLongTask(person);
    expect(asking.status).toBe("input_required");

    // Their YES is recorded (they ARE a member now), but held back on its way to the run...
    let held: AnswerPayload | undefined;
    expect(await answerSizeQuestion(tenant, asking.taskId, true, async (_id, payload) => void (held = payload))).toEqual({ outcome: "sent" });
    // ...while they are removed from the company, as remove_member does...
    await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(orgId, person.userId).run();
    // ...and only then does the answer reach the run.
    await sendAnswerEvent(asking.taskId, held!);

    const [run] = await introspector.get();
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toMatchObject({ status: "cancelled", reason: REMOVED_WHILE_WAITING });
    const row = await rowOf(orgId, asking.taskId);
    expect(row).toMatchObject({ stage: "cancelled", cancelled_by: "server", orders_read: 0, report: null, stop_reason: REMOVED_WHILE_WAITING });
    // And the removed person can no longer reach the task at all (403 before any tool or task method).
    expect((await mcpRequest(person.token, "tasks/get", { taskId: asking.taskId }, asking.taskId)).status).toBe(403);
  });

  it("removed with no answer given: the next look at the task (an admin's) cancels it and terminates the run", async () => {
    const person = await connectAs("Asker", "tasks-removed-waiting@hassan-wholesale.example");
    const orgId = orgOf(person.token);
    cleanUp.push(orgId);
    await seedCompany(orgId);
    await watchRuns();
    const asking = await startLongTask(person);
    await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(orgId, person.userId).run();

    // Another admin of the company looks at it (tasks/get and get_report_status both read it this way).
    const admin: TenantContext = { orgId, userId: "another-admin", role: "admin", tier: "shared", database: "HYPERDRIVE", clientId: "test", requestId: crypto.randomUUID() };
    const status = (await reportStatus(admin, asking.taskId))!;
    expect(status).toMatchObject({ stage: "cancelled", finished: true, stop_reason: REMOVED_WHILE_WAITING });
    expect(taskFromReport(status).status).toBe("cancelled");
    const [run] = await introspector.get();
    await run.waitForStatus("terminated");
    expect((await rowOf(orgId, asking.taskId))).toMatchObject({ cancelled_by: "server", orders_read: 0, report: null });
  });
});
