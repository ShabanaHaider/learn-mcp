// Step 14: the MCP Tasks extension (io.modelcontextprotocol/tasks, 2026-07-28 version), in front of
// step 13's year-end report Workflow.
//
// The idea in one line: a TASK is the standard MCP way to say "this will take a while; here is a
// ticket number, come back and ask". Our ticket number (taskId) IS the report ID, which is also the
// Workflow run's ID. Accounting analogy: the client hands in a job and gets a numbered receipt; the
// job itself is done in the back office (the Workflow); anyone at the counter can look the receipt
// number up in the ledger (the sales_reports row in Neon) and say how far it got.
//
// What the extension adds to the protocol, and where each piece is answered:
//   tools/call generate_sales_report  answers with a CreateTaskResult (resultType "task") instead of the
//                                     usual result, but ONLY when the client said, on that very request,
//                                     that it understands tasks (clientSupportsTasks). Otherwise the tool
//                                     answers the step-13 way, with a report_id (the fallback).
//   tasks/get     the task's current state, READ from the sales_reports row and the Workflow run, so any
//                 copy of the stateless Worker can answer it (book lesson 17.4). Nothing is kept in memory.
//   tasks/update  the person's answer to an input request (here: "this report covers 18 months, run it?")
//   tasks/cancel  stops the work: marks the report cancelled, then TERMINATES the Workflow run
//
// How a report's stage becomes a task status (taskFromReport):
//   queued, reading                    working (statusMessage: "Reading orders: 150 of 380 (39%)")
//   awaiting_confirmation              input_required, with the question in inputRequests
//                                      (working again once the answer is in and the run is checking it)
//   awaiting_approval, approved,
//   published, or any later stop
//   once the figures are saved         completed: result = the same CallToolResult get_report_status gives
//   cancelled, or refused before
//   the figures were saved             cancelled, statusMessage = the reason
//   failed (a step kept failing)       failed, error = a JSON-RPC error with the reason
// The task is about BUILDING the report. Once its figures are saved it is completed (a completed task
// never changes again, says the spec); the manager's approval is a separate step, done with
// approve_report, exactly as in step 13.
//
// Security (the spec's "auth binding", and AGENTS.md's multi-tenancy rules):
//   * every tasks/* request is checked: the report must be in the CALLER'S company (the company from
//     the verified token, never from the request). Another company's task ID gets exactly the same
//     "task not found" error as a made-up one, so a guessed ID reveals nothing, and its run is never touched.
//   * within the company, a task belongs to the person who started it. A company admin may also look at
//     it and cancel it. Only the person who started it may answer its question.
//   * task IDs are random UUIDs (122 random bits): nobody can guess or count them.
import { ProtocolError, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { answerSizeQuestion, BEFORE_FIGURES, cancelReport, reportStatus, type ReportStatus } from "./reports";
import type { TenantContext } from "./tenant";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";

// How often a client should ask again. A report reads 50 orders every couple of seconds.
export const POLL_INTERVAL_MS = 3_000;
// null = no time limit: the task's state lives in Neon for as long as the report row does.
export const TASK_TTL_MS = null;
// The key of the one question a report task may ask. The spec wants each key used once per task,
// and a report asks this question at most once.
export const SIZE_QUESTION = "confirm_long_report";

// JSON-RPC error codes used by tasks/*.
const INVALID_PARAMS = -32602; // the spec: "SHOULD return a JSON-RPC error if the taskId does not correspond to a known task"
const FORBIDDEN = -32003; // a known task of the caller's own company that isn't theirs to touch
const INTERNAL_ERROR = -32603;

// Did the client say, ON THIS REQUEST, that it understands tasks? (2026-07-28: capabilities travel in
// every request's _meta, not once per connection.) The spec: never return a task to a client that didn't.
export function clientSupportsTasks(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.[CLIENT_CAPABILITIES] as { extensions?: Record<string, unknown> } | undefined;
  return capabilities?.extensions?.[TASKS_EXTENSION] !== undefined;
}

// The Task fields every answer carries.
interface TaskBase {
  taskId: string;
  status: "working" | "input_required" | "completed" | "failed" | "cancelled";
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
}
export type DetailedTask =
  | (TaskBase & { status: "working" | "cancelled" })
  | (TaskBase & { status: "input_required"; inputRequests: Record<string, unknown> })
  | (TaskBase & { status: "completed"; result: Record<string, unknown> })
  | (TaskBase & { status: "failed"; error: { code: number; message: string } });

// What tools/call answers with when it starts a task (the spec's CreateTaskResult: Task + resultType "task").
export function createTaskResult(status: ReportStatus): Record<string, unknown> {
  const { result: _result, inputRequests: _inputRequests, error: _error, ...task } = taskFromReport(status) as TaskBase & Record<string, unknown>;
  return { resultType: "task", ...task };
}

// The question, as an elicitation form (the same shape as a direct elicitation/create request).
export function sizeQuestion(status: ReportStatus): Record<string, unknown> {
  const orders = status.orders_total === null ? "" : ` and about ${status.orders_total.toLocaleString("en-US")} orders`;
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message:
        `This sales report covers ${status.months} months (${status.label}: ${status.period_start} to ${status.period_end})${orders}, ` +
        "more than a normal 12-month year-end report. It takes longer to build and its totals mix more than one financial year. " +
        "Do you want to run it?",
      requestedSchema: {
        type: "object",
        properties: {
          confirm: {
            type: "boolean",
            title: `Run the ${status.months}-month report`,
            description: "Yes builds the report. No cancels it, and nothing is read.",
          },
        },
        required: ["confirm"],
      },
    },
  };
}

// "Reading orders: 150 of 380 (39%)": real progress from the Workflow's page steps, never a guess.
export function progressText(status: ReportStatus): string {
  if (status.stage === "queued") return status.size_confirmed ? "Confirmed. Starting to read the orders." : "Queued: the background job is starting.";
  if (status.stage === "awaiting_confirmation") {
    return status.size_confirmed === null ? "Waiting for your answer: this report covers more than 12 months." : "Answer received. Checking it.";
  }
  const total = status.orders_total;
  if (total === null || total === 0) return `Reading orders: ${status.orders_read} read so far.`;
  const percent = Math.min(100, Math.round((status.orders_read / total) * 100));
  return `Reading orders: ${status.orders_read} of ${total} (${percent}%).`;
}

// The task, as tasks/get shows it, worked out from the report's row and its run (see the table at the top).
export function taskFromReport(status: ReportStatus, resultFor: (s: ReportStatus) => Record<string, unknown> = defaultResult): DetailedTask {
  const base = {
    taskId: status.report_id,
    createdAt: status.started_at,
    lastUpdatedAt: status.updated_at,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  // The figures are saved: the task's work is done, whatever happens at approval later.
  if (status.report !== null) {
    return { ...base, status: "completed", statusMessage: `The report is built (stage ${status.stage}).`, result: resultFor(status) };
  }
  switch (status.stage) {
    case "queued":
    case "reading":
      return { ...base, status: "working", statusMessage: progressText(status) };
    case "awaiting_confirmation":
      // Answered already? Then the question is no longer outstanding: the run is checking the answer.
      if (status.size_confirmed !== null) return { ...base, status: "working", statusMessage: progressText(status) };
      return { ...base, status: "input_required", statusMessage: progressText(status), inputRequests: { [SIZE_QUESTION]: sizeQuestion(status) } };
    case "failed":
      return {
        ...base,
        status: "failed",
        statusMessage: status.stop_reason ?? "The report failed.",
        error: { code: INTERNAL_ERROR, message: status.stop_reason ?? "The report failed." },
      };
    default:
      // cancelled, or refused / expired before any figures were saved: the work was stopped.
      return { ...base, status: "cancelled", statusMessage: status.stop_reason ?? "The report was stopped." };
  }
}

function defaultResult(status: ReportStatus): Record<string, unknown> {
  return { content: [{ type: "text", text: `Report ${status.report_id} is built (stage ${status.stage}).` }], structuredContent: { report: status, recent: [] } };
}

const taskIdSchema = z.string().min(1).max(64);
const notFound = () => new ProtocolError(INVALID_PARAMS, "Task not found. Check the task ID; only your company's tasks can be seen.");

// Adds the extension to one request's server: declares it in server/discover's capabilities and answers
// tasks/get, tasks/update and tasks/cancel for this request's company only. `resultFor` builds a
// completed task's result (index.ts passes the same text and data as get_report_status).
export function attachTasks(server: McpServer, tenant: TenantContext, resultFor: (s: ReportStatus) => Record<string, unknown>): void {
  const low = server.server;
  low.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  // Finds the caller's task: in their company (else "not found", the same as a made-up ID), and theirs
  // or they are a company admin (else "forbidden": same company, so nothing leaks to an outsider).
  async function ownTask(taskId: string): Promise<ReportStatus> {
    if (!/^[0-9a-fA-F-]{36}$/.test(taskId)) throw notFound();
    const status = await reportStatus(tenant, taskId);
    if (!status) throw notFound();
    if (!status.started_by_you && tenant.role !== "admin") {
      throw new ProtocolError(FORBIDDEN, "Forbidden: this task belongs to another person in your company. Only they or a company admin can see it.");
    }
    return status;
  }

  low.setRequestHandler("tasks/get", { params: z.object({ taskId: taskIdSchema }).loose() }, async ({ taskId }) => {
    const status = await ownTask(taskId);
    console.log(JSON.stringify({ event: "task_get", orgId: tenant.orgId, requestId: tenant.requestId, taskId, stage: status.stage }));
    return { ...taskFromReport(status, resultFor) };
  });

  // The answer arrives in ctx.mcpReq.inputResponses (the SDK lifts it out of params, as for any
  // multi round-trip answer). Shape: { confirm_long_report: { action: "accept", content: { confirm: true } } }.
  low.setRequestHandler("tasks/update", { params: z.object({ taskId: taskIdSchema }).loose() }, async ({ taskId }, ctx) => {
    const status = await ownTask(taskId);
    const responses = (ctx.mcpReq.inputResponses ?? {}) as Record<string, unknown>;
    const answer = responses[SIZE_QUESTION] as { action?: unknown; content?: { confirm?: unknown } } | undefined;
    // The spec: ignore answers to keys that aren't outstanding (never asked, or already answered).
    if (answer === undefined || status.stage !== "awaiting_confirmation" || status.size_confirmed !== null) return {};
    if (!status.started_by_you) {
      throw new ProtocolError(FORBIDDEN, "Forbidden: only the person who asked for this report can answer its question.");
    }
    // Only an explicit yes runs it. "decline", "cancel" or an unticked box mean no.
    const confirmed = answer.action === "accept" && answer.content?.confirm === true;
    const sent = await answerSizeQuestion(tenant, taskId, confirmed);
    console.log(JSON.stringify({ event: "task_update", orgId: tenant.orgId, requestId: tenant.requestId, taskId, outcome: sent.outcome, confirmed }));
    return {};
  });

  // Cancelling is cooperative in the spec, but here it really stops the work: the row is marked
  // cancelled, then the Workflow run is terminated (cancelReport). A task that is already finished
  // (completed, failed, cancelled) is left as it is, and the request is still acknowledged.
  low.setRequestHandler("tasks/cancel", { params: z.object({ taskId: taskIdSchema }).loose() }, async ({ taskId }) => {
    await ownTask(taskId);
    const result = await cancelReport(tenant, taskId, BEFORE_FIGURES);
    if (result.outcome === "not_found") throw notFound();
    if (result.outcome === "forbidden") throw new ProtocolError(FORBIDDEN, "Forbidden: only the person who asked for this report or a company admin can cancel it.");
    console.log(JSON.stringify({ event: "task_cancel", orgId: tenant.orgId, requestId: tenant.requestId, taskId, outcome: result.outcome }));
    return {};
  });
}

