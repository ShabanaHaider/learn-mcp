// Step 15's part of the cross-tenant suite: EVENTS. One company must never receive, read or touch
// another company's events or subscriptions:
//
//   1. webhook delivery: A's new order reaches A's subscriber only, never B's (B is on the dedicated tier)
//   2. a forged queue message (B's company in the envelope, A's event ID) finds nothing and sends nothing
//   3. reading: B's events/poll and list_recent_events never show A's order, and A's cursor, used by B,
//      is refused with exactly the error a made-up cursor gets
//   4. subscriptions: B can't remove A's subscription (it is found by company and person, never by ID),
//      and A's subscribers list holds only A's people
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { processEventMessage } from "../../src/events";
import { userState } from "../../src/user-state";
import { setResolverForTests } from "../../src/webhooks";
import { callMethod, callTool, connectAs, type Connected } from "../oauth";
import { asOwner, deleteCompany, makeDedicated, orgOf, seedCompany } from "../db";

const SECRET = "whsec_" + btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => 200 - i)));
const A_HOOK = "https://a-hooks.stockroom-test.example/orders";
const B_HOOK = "https://b-hooks.stockroom-test.example/orders";
const realFetch = globalThis.fetch;
let posts: { url: string; body: Record<string, unknown> }[] = [];

let a: Connected; // Hassan, admin of A (shared tier)
let b: Connected; // Imran, admin of B (dedicated tier)
let aOrg: string;
let bOrg: string;
let aOrderNo: string;
let aEventId: string;

beforeAll(async () => {
  setResolverForTests(async () => ["93.184.216.34"]);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes(".stockroom-test.example")) return realFetch(input, init);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (body.type === "verification") return Response.json({ challenge: body.challenge });
    posts.push({ url, body });
    return new Response(null, { status: 204 });
  });
  vi.spyOn(env.EVENTS, "sendBatch").mockResolvedValue(undefined as never); // the test delivers events itself

  a = await connectAs("Mr. Hassan", "hassan-events-x@hassan-wholesale.example");
  b = await connectAs("Mr. Imran", "imran-events-x@indus-retail.example");
  aOrg = orgOf(a.token);
  bOrg = orgOf(b.token);
  await makeDedicated(bOrg);
  await seedCompany(aOrg);
  await seedCompany(bOrg, "dedicated");

  for (const [person, url] of [[a, A_HOOK], [b, B_HOOK]] as const) {
    const reply = await callMethod(person.token, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url, secret: SECRET }, cursor: null });
    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  }
  const order = await callTool(a.token, "create_order", { customer: "Lahore Traders", items: [{ product: "Basmati Rice 5kg", quantity: 4 }] });
  aOrderNo = String(order.result!.structuredContent!.order_no);
  aEventId = await asOwner(async (db) => (await db.query("SELECT event_id::text AS id FROM events_outbox WHERE org_id = $1 AND name = 'order.created' ORDER BY seq DESC LIMIT 1", [aOrg])).rows[0].id);
});
afterAll(async () => {
  vi.restoreAllMocks();
  setResolverForTests(null);
  await deleteCompany(aOrg);
  await deleteCompany(bOrg); // its directory entry
  await deleteCompany(bOrg, "dedicated");
});

describe("1. webhook delivery stays inside the company", () => {
  it("A's new order is POSTed to A's subscriber only, never to B's", async () => {
    posts = [];
    const result = await processEventMessage({ envelope: { orgId: aOrg, userId: a.userId, requestId: "x" }, eventId: aEventId });
    expect(result).toMatchObject({ outcome: "delivered", delivered: 1 });
    expect(posts.map((p) => p.url)).toEqual([A_HOOK]);
    expect(posts[0].body).toMatchObject({ data: { order_no: aOrderNo } });
  });
});

describe("2. a forged message: B's company with A's event ID", () => {
  it("finds nothing in B's outbox, and sends nothing to anyone", async () => {
    posts = [];
    const result = await processEventMessage({ envelope: { orgId: bOrg, userId: b.userId, requestId: "forged" }, eventId: aEventId });
    expect(result).toMatchObject({ outcome: "not_found", delivered: 0 });
    expect(posts).toEqual([]);
  });
});

describe("3. reading: B never sees A's events", () => {
  it("B's events/poll from the start of its stream, and list_recent_events, never contain A's order", async () => {
    const listed = await callTool(b.token, "list_recent_events", { hours: 720, limit: 50 });
    expect(JSON.stringify(listed.result!.structuredContent)).not.toContain(aOrderNo);
    expect(JSON.stringify(listed.result!.structuredContent)).not.toContain(aEventId);
    const start = await callMethod(b.token, "events/poll", { name: "order.created", arguments: {}, cursor: null });
    const next = await callMethod(b.token, "events/poll", { name: "order.created", arguments: {}, cursor: start.result!.cursor });
    expect(next.result!.events).toEqual([]);
  });

  it("A's cursor, used by B, gets exactly the error a made-up cursor gets", async () => {
    const aCursor = (await callMethod(a.token, "events/poll", { name: "order.created", arguments: {}, cursor: null })).result!.cursor as string;
    const withA = await callMethod(b.token, "events/poll", { name: "order.created", arguments: {}, cursor: aCursor });
    const madeUp = await callMethod(b.token, "events/poll", { name: "order.created", arguments: {}, cursor: "c1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
    expect(withA.result).toBeUndefined();
    expect(withA.error).toEqual(madeUp.error);
    // And through the fallback tool.
    const tool = await callTool(b.token, "list_recent_events", { after: aCursor });
    expect(tool.result!.isError).toBe(true);
  });
});

describe("4. subscriptions belong to one person in one company", () => {
  it("B unsubscribing with A's address, event and filters finds nothing; A's subscription is untouched", async () => {
    const reply = await callMethod(b.token, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: A_HOOK } });
    expect(reply.error?.code).toBe(-32023);
    const aSubs = await userState({ orgId: aOrg, userId: a.userId }).listSubscriptions();
    expect(aSubs.map((s) => s.url)).toEqual([A_HOOK]);
  });

  it("each company's subscriber list holds only its own people, in its own database", async () => {
    const shared = await asOwner(async (db) => (await db.query("SELECT org_id, user_id FROM event_subscribers WHERE org_id = ANY($1)", [[aOrg, bOrg]])).rows);
    expect(shared).toEqual([{ org_id: aOrg, user_id: a.userId }]);
    const dedicated = await asOwner(async (db) => (await db.query("SELECT org_id, user_id FROM event_subscribers WHERE org_id = ANY($1)", [[aOrg, bOrg]])).rows, "dedicated");
    expect(dedicated).toEqual([{ org_id: bOrg, user_id: b.userId }]);
  });
});
