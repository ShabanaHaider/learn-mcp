// Step 12's part of the cross-tenant suite: bulk imports and their queue messages. Every attempt to
// read another company's import, or to make a queue message write into another company, must FAIL.
//
//   1. status: B never sees A's import, with exactly the answer an unknown ID gets
//   2. messages: a message whose envelope doesn't match the import (another company, another person,
//      or a company the person isn't in) writes nothing anywhere
//   3. the company never comes from the file or the arguments: an org_id column is refused, an
//      org_id argument is ignored, and B's import lands in B's own (dedicated) database only
import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import worker from "../../src/index";
import { importStatus, ORDER_IMPORTS_QUEUE, readImportCsv, startImport, type ImportMessage } from "../../src/imports";
import type { TenantContext } from "../../src/tenant";
import { callTool, connectAs, type Connected, type RpcReply } from "../oauth";
import { asOwner, deleteCompany, makeDedicated, orgOf, seedCompany, type Place } from "../db";

const content = (reply: RpcReply) => reply.result!.structuredContent as Record<string, unknown>;
const text = (reply: RpcReply) => reply.result!.content![0].text;

const CSV = "order_date,customer,product,quantity\n2025-05-01,Lahore Traders,Basmati Rice 5kg,3\n2025-05-02,Multan Mart,Cooking Oil 5L,2";

let a: Connected; // Hassan, admin of A (shared tier)
let b: Connected; // Imran, admin of B (dedicated tier)
let aOrg: string;
let bOrg: string;
let aTenant: TenantContext;
beforeAll(async () => {
  a = await connectAs("Mr. Hassan", "hassan-imports@hassan-wholesale.example");
  b = await connectAs("Mr. Imran", "imran-imports@indus-retail.example");
  aOrg = orgOf(a.token);
  bOrg = orgOf(b.token);
  await makeDedicated(bOrg);
  await seedCompany(aOrg);
  await seedCompany(bOrg, "dedicated");
  aTenant = { orgId: aOrg, userId: a.userId, role: "admin", tier: "shared", database: "HYPERDRIVE", clientId: "test", requestId: crypto.randomUUID() };
});
afterAll(async () => {
  await deleteCompany(aOrg);
  await deleteCompany(bOrg); // its directory entry
  await deleteCompany(bOrg, "dedicated");
});

// A's import, held back from the queue so the tests decide what is delivered.
async function heldImportOfA(): Promise<{ importId: string; message: ImportMessage }> {
  let held: ImportMessage[] = [];
  const { import_id } = await startImport(aTenant, readImportCsv(CSV), null, async (messages) => {
    held = messages;
  });
  return { importId: import_id, message: held[0] };
}

async function deliver(body: unknown) {
  const batch = createMessageBatch(ORDER_IMPORTS_QUEUE, [{ id: crypto.randomUUID(), timestamp: new Date(), attempts: 1, body }]);
  const ctx = createExecutionContext();
  await worker.queue(batch, env, ctx);
  return getQueueResult(batch, ctx);
}

function rowsOf(table: "orders" | "import_rows" | "imports", orgId: string, place: Place = "shared"): Promise<number> {
  return asOwner(async (db) => (await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId])).rows[0].n, place);
}

describe("1. import status", () => {
  it("B asking for A's import gets exactly the answer an unknown ID gets", async () => {
    const { importId } = await heldImportOfA();
    const theirs = await callTool(b.token, "get_import_status", { import_id: importId });
    const unknownId = crypto.randomUUID();
    const unknown = await callTool(b.token, "get_import_status", { import_id: unknownId });
    expect(theirs.result!.isError).toBe(true);
    expect(text(theirs).replace(importId, "<id>")).toBe(text(unknown).replace(unknownId, "<id>"));
    // And B's list of latest imports doesn't include A's.
    const recent = content(await callTool(b.token, "get_import_status", {})).recent as { import_id: string }[];
    expect(recent.map((r) => r.import_id)).not.toContain(importId);
  });
});

describe("2. queue messages that don't match their import write nothing", () => {
  it("B's envelope on A's import: not found, nothing written in either company", async () => {
    const { importId, message } = await heldImportOfA();
    const before = { aOrders: await rowsOf("orders", aOrg), bOrders: await rowsOf("orders", bOrg, "dedicated") };
    const forged = { ...message, envelope: { orgId: bOrg, userId: b.userId, requestId: "forged" } };
    const result = await deliver(forged);
    expect(result.explicitAcks).toHaveLength(1); // dropped, not retried
    expect(await rowsOf("orders", aOrg)).toBe(before.aOrders);
    expect(await rowsOf("orders", bOrg, "dedicated")).toBe(before.bOrders);
    expect(await importStatus(aTenant, importId)).toMatchObject({ status: "queued", rows_imported: 0, rows_failed: 0 });
  });

  it("A's own company but another person's envelope: not found, nothing written", async () => {
    const { importId, message } = await heldImportOfA();
    const before = await rowsOf("orders", aOrg);
    // B is not a member of A, so the envelope check refuses before anything is looked up.
    await deliver({ ...message, envelope: { orgId: aOrg, userId: b.userId, requestId: "forged" } });
    expect(await rowsOf("orders", aOrg)).toBe(before);
    expect(await importStatus(aTenant, importId)).toMatchObject({ status: "queued", rows_imported: 0 });
  });

  it("A's person with B's company in the envelope: refused, and neither company is touched", async () => {
    const { importId, message } = await heldImportOfA();
    const before = { aOrders: await rowsOf("orders", aOrg), bImports: await rowsOf("imports", bOrg, "dedicated") };
    await deliver({ ...message, envelope: { orgId: bOrg, userId: a.userId, requestId: "forged" } });
    expect(await rowsOf("orders", aOrg)).toBe(before.aOrders);
    expect(await rowsOf("imports", bOrg, "dedicated")).toBe(before.bImports);
    expect(await importStatus(aTenant, importId)).toMatchObject({ status: "queued" }); // A's import is not stopped by a forgery
  });

  it("the genuine message still works afterwards", async () => {
    const { importId, message } = await heldImportOfA();
    await deliver(message);
    expect(await importStatus(aTenant, importId)).toMatchObject({ status: "finished", rows_imported: 2 });
  });
});

describe("3. the company never comes from the file or the arguments", () => {
  it("a CSV with an org_id column is refused before anything is queued", async () => {
    const reply = await callTool(a.token, "bulk_import_orders", { csv: `org_id,${CSV.split("\n")[0]}\n${bOrg},2025-05-01,Lahore Traders,Basmati Rice 5kg,1` });
    expect(reply.result!.isError).toBe(true);
    expect(text(reply)).toMatch(/company is never a column/);
  });

  it("an org_id argument is ignored, and B's import lands only in B's dedicated database", async () => {
    const shared = { a: await rowsOf("orders", aOrg), b: await rowsOf("orders", bOrg) };
    const dedicatedBefore = await rowsOf("orders", bOrg, "dedicated");
    const reply = await callTool(b.token, "bulk_import_orders", { csv: CSV, org_id: aOrg });
    expect(reply.result!.isError, text(reply)).toBeFalsy();
    const importId = String(content(reply).import_id);

    // Wait for the local queue to deliver it (at most 60 seconds).
    let status: Record<string, unknown> = {};
    for (let tries = 0; tries < 120 && !status.finished; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      status = content(await callTool(b.token, "get_import_status", { import_id: importId })).import as Record<string, unknown>;
    }
    expect(status).toMatchObject({ status: "finished", rows_imported: 2 });
    expect(await rowsOf("orders", bOrg, "dedicated")).toBe(dedicatedBefore + 2);
    expect(await rowsOf("orders", bOrg)).toBe(shared.b); // nothing of B's in the shared database
    expect(await rowsOf("orders", aOrg)).toBe(shared.a); // and nothing in A
    expect(await rowsOf("imports", bOrg)).toBe(0); // the import's records live with B's data too
    expect(await rowsOf("imports", bOrg, "dedicated")).toBe(1);
  });
});
