// Step 17: TELEMETRY. One structured log line for every tool call, and named spans (the boxes on
// Cloudflare's trace timeline) around the slow things a call touches: the database, the queues and
// the Workflow.
//
// Accounting picture: the audit log (step 16) is the signed ledger of WHO did WHAT. This is the
// time sheet: how long each job took, where the time went and whether it went wrong. A ledger
// entry never changes; a time sheet is for finding the slow desk and the broken process.
//
// The rules for every line this file writes (they are what OBSERVABILITY.md promises, and
// tests/telemetry.test.ts checks each one):
//   - it is ONE line of JSON (so Workers Logs can search and count its fields)
//   - it carries the company, the person and the request ID, so one customer's problem can be found
//   - it never carries the call's arguments or its results (they hold customers' names, amounts, ...)
//   - it never carries a secret: free text is cleaned with redact() and short codes are checked
import { tracing } from "cloudflare:workers";
import { cleanDetail, type AuditOutcome } from "./audit-codes";
import { safeError } from "./security";

// What the person at the keyboard can't see but you will need: the fields of a "tool_call" line.
export interface ToolCallLog {
  event: "tool_call";
  tool: string;
  orgId: string;
  userId: string;
  requestId: string;
  durationMs: number;
  outcome: AuditOutcome;
  // A short code saying why, such as "rate_limited" or "forbidden_role". Letters, digits and a few
  // separators only (cleanDetail), at most 120 characters.
  detail?: string;
  // The kind of exception, such as "TypeError". Never its message, which can quote a row.
  errorType?: string;
}

export interface ToolCallFacts {
  tool: string;
  orgId: string;
  userId: string;
  requestId: string;
  durationMs: number;
  outcome: AuditOutcome;
  detail?: string;
  errorType?: string;
}

// Pure function (no clock, no database), so a test can feed it anything and read what comes out.
export function buildToolCallLog(facts: ToolCallFacts): ToolCallLog {
  const line: ToolCallLog = {
    event: "tool_call",
    tool: facts.tool.slice(0, 100),
    orgId: facts.orgId,
    userId: facts.userId,
    requestId: facts.requestId,
    durationMs: Math.max(0, Math.round(facts.durationMs)),
    outcome: facts.outcome,
  };
  const detail = cleanDetail(facts.detail);
  if (detail) line.detail = detail;
  // An error type is a class name. Anything that doesn't look like one is replaced, never printed.
  if (facts.errorType) line.errorType = /^[A-Za-z][A-Za-z0-9_.]{0,59}$/.test(facts.errorType) ? facts.errorType : "UnknownError";
  return line;
}

// The kind of an exception as a safe word: "TypeError", "DatabaseError"... never the message.
export function errorTypeOf(error: unknown): string {
  return error instanceof Error && error.name ? error.name : "UnknownError";
}

// ---------------------------------------------------------------------------
// Spans
// ---------------------------------------------------------------------------
type SpanValue = string | number | boolean;
export type SpanAttributes = Record<string, SpanValue>;

// Runs fn inside a named span, so the trace shows how long it took and what it was part of (spans
// nest by themselves: a "db.transaction" started inside a "tool get_sales_summary" is its child).
// Attribute VALUES must be as safe as log lines: ids, names of our own tools, counts. Never data.
// If this Workers runtime has no tracing (an older compatibility date, or a test), fn simply runs.
export function span<T>(name: string, attributes: SpanAttributes, fn: (setAttribute: (key: string, value: SpanValue) => void) => Promise<T>): Promise<T> {
  const enter = (tracing as { enterSpan?: typeof tracing.enterSpan } | undefined)?.enterSpan;
  if (typeof enter !== "function") return fn(() => undefined);
  return tracing.enterSpan(name, (s) => {
    for (const [key, value] of Object.entries(attributes)) s.setAttribute(key, value);
    return fn((key, value) => s.setAttribute(key, value));
  });
}

// ---------------------------------------------------------------------------
// One tool call: a span around it, and one log line when it ends, however it ends.
// ---------------------------------------------------------------------------
export interface CallIdentity {
  orgId: string;
  userId: string;
  requestId: string;
}

export type NoteOutcome = (outcome: AuditOutcome, detail?: string) => void;

export async function withToolTelemetry<T>(who: CallIdentity, tool: string, fn: (note: NoteOutcome) => Promise<T>): Promise<T> {
  const started = Date.now();
  // If a tool ends without saying how, it is logged as an error with this code: that is itself a bug to find.
  let outcome: AuditOutcome = "error";
  let detail: string | undefined = "no_outcome_recorded";
  let errorType: string | undefined;
  return span(`tool ${tool}`, { "tool.name": tool, "org.id": who.orgId, "request.id": who.requestId }, async (setAttribute) => {
    try {
      return await fn((o, d) => {
        outcome = o;
        detail = d;
      });
    } catch (error) {
      errorType = errorTypeOf(error);
      outcome = "error";
      detail = detail === "no_outcome_recorded" ? "exception" : detail;
      throw error;
    } finally {
      const line = buildToolCallLog({ tool, ...who, durationMs: Date.now() - started, outcome, detail, errorType });
      setAttribute("tool.outcome", line.outcome);
      if (line.detail) setAttribute("tool.detail", line.detail);
      // "refused" and "declined" are the system working as designed, so they are plain logs, not errors.
      (line.outcome === "error" ? console.error : console.log)(JSON.stringify(line));
    }
  });
}

// For code that has an exception and wants a log line with no data in it.
export function logFailure(event: string, who: Partial<CallIdentity>, error: unknown): void {
  console.error(JSON.stringify({ event, ...who, errorType: errorTypeOf(error), error: safeError(error) }));
}
