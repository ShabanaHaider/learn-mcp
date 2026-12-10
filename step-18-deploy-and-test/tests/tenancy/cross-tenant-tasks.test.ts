// Step 14's part of the cross-tenant suite: MCP tasks. A task ID is a ticket number; holding another
// company's ticket number must get you NOTHING:
//
//   1. tasks/get, tasks/update and tasks/cancel with A's task ID, sent by B (an admin of B, on the
//      dedicated tier), get exactly the error a made-up ID gets: same code, same message
//   2. and none of them changes A's task: it still waits for A's answer, its run still waits, and only
//      A can answer it
//   3. the fallback tools say the same: get_report_status and cancel_sales_report with A's ID
import { env } from "cloudflare:workers";
import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SIZE_QUESTION } from "../../src/tasks";
import { callTool, callToolWithTasks, connectAs, taskMethod, type Connected, type RpcReply } from "../oauth";
import { asOwner, deleteCompany, makeDedicated, orgOf, seedCompany } from "../db";

const text = (reply: RpcReply) => reply.result!.content![0].text;

let a: Connected; // Hassan, admin of A (shared tier)
let b: Connected; // Imran, admin of B (dedicated tier)
let aOrg: string;
let bOrg: string;
let aTask: string; // A's 18-month report task, waiting for A's answer (input_required)
let introspector: WorkflowIntrospector;

async function taskOf(token: string, taskId: string) {
  return (await taskMethod(token, "tasks/get", { taskId })).result as Record<string, unknown>;
}

function aRow() {
  return asOwner(async (db) => (await db.query("SELECT stage, size_confirmed, orders_read FROM sales_reports WHERE org_id = $1 AND report_id = $2", [aOrg, aTask])).rows[0]);
}

beforeAll(async () => {
  a = await connectAs("Mr. Hassan", "hassan-tasks@hassan-wholesale.example");
  b = await connectAs("Mr. Imran", "imran-tasks@indus-retail.example");
  aOrg = orgOf(a.token);
  bOrg = orgOf(b.token);
  await makeDedicated(bOrg);
  await seedCompany(aOrg);
  await seedCompany(bOrg, "dedicated");
  introspector = await introspectWorkflow(env.SALES_REPORTS);
  await introspector.modifyAll(async (m) => m.disableSleeps());
  const handle = await callToolWithTasks(a.token, "generate_sales_report", { from_month: "2025-06", to_month: "2026-11" });
  aTask = String(handle.result!.taskId);
  for (let tries = 0; tries < 240 && (await taskOf(a.token, aTask)).status !== "input_required"; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  expect((await taskOf(a.token, aTask)).status).toBe("input_required");
});
afterAll(async () => {
  await introspector.dispose();
  await deleteCompany(aOrg);
  await deleteCompany(bOrg); // its directory entry
  await deleteCompany(bOrg, "dedicated");
});

describe("1. B holding A's task ID gets exactly what a made-up ID gets", () => {
  for (const method of ["tasks/get", "tasks/update", "tasks/cancel"] as const) {
    it(`${method}`, async () => {
      const yes = { [SIZE_QUESTION]: { action: "accept", content: { confirm: true } } };
      const theirs = await taskMethod(b.token, method, { taskId: aTask, inputResponses: yes });
      const unknown = await taskMethod(b.token, method, { taskId: crypto.randomUUID(), inputResponses: yes });
      expect(theirs.result).toBeUndefined();
      expect(theirs.error).toBeDefined();
      expect(theirs.error).toEqual(unknown.error);
    });
  }
});

describe("2. none of it touched A's task", () => {
  it("A's task still waits for A's answer, nothing was read, and its run is still waiting", async () => {
    expect(await aRow()).toMatchObject({ stage: "awaiting_confirmation", size_confirmed: null, orders_read: 0 });
    expect(await taskOf(a.token, aTask)).toMatchObject({ status: "input_required" });
    // Still alive (the local engine says "running" or "waiting" for a run paused at waitForEvent), never stopped.
    expect(["running", "waiting"]).toContain((await (await env.SALES_REPORTS.get(aTask)).status()).status);
  });

  it("A can still answer it, and it runs in A's own database", async () => {
    await taskMethod(a.token, "tasks/update", { taskId: aTask, inputResponses: { [SIZE_QUESTION]: { action: "accept", content: { confirm: true } } } });
    let task = await taskOf(a.token, aTask);
    for (let tries = 0; tries < 240 && !["completed", "failed", "cancelled"].includes(String(task.status)); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      task = await taskOf(a.token, aTask);
    }
    expect(task.status).toBe("completed");
    // B's dedicated database never got a row for it.
    const inB = await asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM sales_reports WHERE report_id = $1", [aTask])).rows[0].n, "dedicated");
    expect(inB).toBe(0);
  });
});

describe("3. the fallback tools say the same", () => {
  it("get_report_status and cancel_sales_report with A's ID answer like an unknown ID, and change nothing", async () => {
    const unknownId = crypto.randomUUID();
    for (const tool of ["get_report_status", "cancel_sales_report"]) {
      const theirs = await callTool(b.token, tool, { report_id: aTask });
      const unknown = await callTool(b.token, tool, { report_id: unknownId });
      expect(theirs.result!.isError, tool).toBe(true);
      expect(text(theirs).replace(aTask, "<id>"), tool).toBe(text(unknown).replace(unknownId, "<id>"));
    }
    expect((await aRow()).stage).toBe("awaiting_approval");
  });
});
