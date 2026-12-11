// Step 15's tests for business events (the MCP Events extension) and the transactional outbox:
//   1. webhook safety: which callback addresses are refused, the whsec_ secret, Standard Webhooks signing
//   2. the outbox: create_order writes order.created in the same transaction; a failed order writes
//      nothing; sales.threshold_reached is written ONCE, by the order that crosses the monthly target
//   3. events/list, events/poll (cursor, filter, maxAgeMs) and events/stream (Unsupported), through /mcp
//   4. webhooks through /mcp: subscribe (address checks, the verification handshake), unsubscribe
//   5. the queue consumer: a signed POST to the subscriber; a DUPLICATE delivery is ignored (one after
//      the other, and at the same moment); a failed POST is retried with the same webhook-id and only
//      the failed subscriber gets it again
//   6. authority at delivery time: a subscriber removed from the company loses its subscriptions, and
//      gets nothing
//   7. the outbox sweeper re-sends an event whose send failed after the commit
//   8. list_recent_events, the fallback tool
// The tests never reach the internet: DNS answers come from a fixed test resolver, and every POST to
// a test hook address is answered by a fake receiver (a stand-in for fetch).
import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult, runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { EVENTS_QUEUE, processEventMessage, publishEvents, sweepOutbox, type EventMessage } from "../src/events";
import { userState, type UserState } from "../src/user-state";
import { tenantObjectName } from "../src/tenant";
import { checkCallbackUrl, isPublicIp, parseSecret, setResolverForTests, sign } from "../src/webhooks";
import { callMethod, callTool, connectAs, type Connected, type RpcReply } from "./oauth";
import { asOwner, deleteCompany, orgOf, seedCompany } from "./db";

const text = (reply: RpcReply) => reply.result!.content![0].text;
const SECRET = "whsec_" + btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const HOOKS = "https://hooks.stockroom-test.example";

// ---- a fake internet: DNS answers, and a webhook receiver that records what it gets -------------
interface Received {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  raw: string;
}
let received: Received[] = [];
let failNext = 0; // how many of the next POSTs (not verifications) answer 503
let echoChallenge = true;
const realFetch = globalThis.fetch;

function installFakeInternet() {
  setResolverForTests(async (host) => {
    if (host === "internal-hooks.stockroom-test.example") return ["10.0.0.5"];
    if (host.endsWith(".stockroom-test.example")) return ["93.184.216.34"];
    throw new Error("no such host");
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://") || !new URL(url).hostname.endsWith(".stockroom-test.example")) return realFetch(input, init);
    const raw = String(init?.body ?? "");
    const body = JSON.parse(raw) as Record<string, unknown>;
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    if (body.type === "verification") {
      return echoChallenge ? Response.json({ challenge: body.challenge }) : Response.json({ ok: true });
    }
    received.push({ url, headers, body, raw });
    if (failNext > 0) {
      failNext--;
      return new Response("busy", { status: 503 });
    }
    return new Response(null, { status: 204 });
  });
}

let a: Connected; // Hassan, admin of a shared-tier company
let orgId: string;

beforeAll(async () => {
  a = await connectAs("Mr. Hassan", "hassan-events@hassan-wholesale.example");
  orgId = orgOf(a.token);
  await seedCompany(orgId);
  installFakeInternet();
  // The tools put events on the real local queue, whose consumer would deliver them in the background,
  // at moments the tests don't control. Hold them instead: the tests deliver each event themselves.
  vi.spyOn(env.EVENTS, "sendBatch").mockResolvedValue(undefined as never);
});
afterEach(() => {
  received = [];
  failNext = 0;
  echoChallenge = true;
});
afterAll(async () => {
  vi.restoreAllMocks();
  setResolverForTests(null);
  await deleteCompany(orgId);
});

// Creates one small order through the real tool. A few rice bags: about 2,000 to 5,000 PKR.
async function createOrder(token: string, quantity = 1): Promise<string> {
  const reply = await callTool(token, "create_order", { customer: "Lahore Traders", items: [{ product: "Basmati Rice 5kg", quantity }] });
  expect(reply.result!.isError, text(reply)).toBeFalsy();
  return String(reply.result!.structuredContent!.order_no);
}

function outbox(org: string) {
  return asOwner(
    async (db) =>
      (await db.query("SELECT event_id::text AS event_id, name, data, published_at FROM events_outbox WHERE org_id = $1 ORDER BY seq", [org])).rows as {
        event_id: string;
        name: string;
        data: Record<string, unknown>;
        published_at: Date | null;
      }[],
  );
}

function messageFor(org: string, userId: string, eventId: string): EventMessage {
  return { envelope: { orgId: org, userId, requestId: crypto.randomUUID() }, eventId };
}

async function subscribe(token: string, url: string, args: Record<string, unknown> = {}, name = "order.created"): Promise<RpcReply> {
  return callMethod(token, "events/subscribe", { name, arguments: args, delivery: { mode: "webhook", url, secret: SECRET }, cursor: null });
}

describe("1. webhook safety", () => {
  it("refuses private, local and reserved addresses, and anything that isn't https", async () => {
    for (const ip of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "172.20.0.1", "192.168.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
    expect(isPublicIp("93.184.216.34")).toBe(true);
    expect(isPublicIp("2606:4700::1111")).toBe(true);
    const refused = [
      "http://hooks.stockroom-test.example/x", // not https
      "https://user:pass@hooks.stockroom-test.example/x", // credentials in the address
      "https://hooks.stockroom-test.example:8443/x", // another port
      "https://localhost/x",
      "https://printer.local/x",
      "https://169.254.169.254/latest/meta-data", // cloud metadata
      "https://[::1]/x",
      "https://internal-hooks.stockroom-test.example/x", // a public-looking name that points to 10.0.0.5
      "https://unknown-host.invalid/x", // can't be looked up
      "not a url",
    ];
    for (const url of refused) expect((await checkCallbackUrl(url)).ok, url).toBe(false);
    expect((await checkCallbackUrl(`${HOOKS}/ok`)).ok).toBe(true);
  });

  it("accepts only a whsec_ secret of 24 to 64 random bytes", () => {
    expect(parseSecret(SECRET)).not.toBeNull();
    expect(parseSecret("whsec_" + btoa("too short"))).toBeNull();
    expect(parseSecret("not-a-secret")).toBeNull();
    expect(parseSecret("whsec_" + btoa("x".repeat(65)))).toBeNull();
  });

  it("signs exactly as Standard Webhooks does (the spec's own example)", async () => {
    const signature = await sign("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}');
    expect(signature).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });
});

describe("2. the outbox: events are written with the order, or not at all", () => {
  it("create_order writes order.created in the same transaction: number, date, customer NAME and total, no email", async () => {
    const before = (await outbox(orgId)).length;
    const orderNo = await createOrder(a.token, 2);
    const events = (await outbox(orgId)).slice(before);
    const created = events.find((e) => e.name === "order.created")!;
    expect(created.data).toMatchObject({ order_no: orderNo, customer_name: "Lahore Traders", lines: 1 });
    expect(Number(created.data.total_pkr)).toBeGreaterThan(0);
    expect(JSON.stringify(created.data)).not.toMatch(/@|email|city/i);
  });

  it("an order that fails (unknown product) writes no event: it rolled back with the order", async () => {
    const before = (await outbox(orgId)).length;
    const reply = await callTool(a.token, "create_order", { customer: "Lahore Traders", items: [{ product: "Gold Bars", quantity: 1 }] });
    expect(reply.result!.isError).toBe(true);
    expect((await outbox(orgId)).length).toBe(before);
  });

  it("sales.threshold_reached is written once, by the order that crosses the monthly target", async () => {
    // This month's sales so far, then a target just above them: the next order crosses it.
    const month = new Date().toISOString().slice(0, 7);
    const soFar = await asOwner(
      async (db) =>
        Number(
          (
            await db.query(
              `SELECT coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS t FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
               WHERE o.org_id = $1 AND to_char(o.order_date, 'YYYY-MM') = $2`,
              [orgId, month],
            )
          ).rows[0].t,
        ),
    );
    expect((await callTool(a.token, "update_company_playbook", { monthly_revenue_target: soFar + 1 })).result!.isError).toBeFalsy();
    const crossing = await createOrder(a.token, 1);
    await createOrder(a.token, 1); // after the target: no second event
    const thresholds = (await outbox(orgId)).filter((e) => e.name === "sales.threshold_reached");
    expect(thresholds).toHaveLength(1);
    expect(thresholds[0].data).toMatchObject({ month, threshold_pkr: soFar + 1, crossed_by_order_no: crossing });
    expect(Number(thresholds[0].data.total_pkr)).toBeGreaterThanOrEqual(soFar + 1);
  });

  it("a failed send after the commit loses nothing: the event stays unpublished for the sweeper", async () => {
    await publishEvents({ orgId, userId: a.userId, requestId: "r1" }, [crypto.randomUUID()], async () => {
      throw new Error("queue unavailable");
    }); // must not throw
  });
});

describe("3. events/list, events/poll and events/stream through /mcp", () => {
  it("events/list: both event types, with their filters, payload schemas and delivery modes", async () => {
    const reply = await callMethod(a.token, "events/list", {});
    const events = reply.result!.events as { name: string; delivery: string[]; inputSchema: { properties?: Record<string, unknown> }; payloadSchema: object }[];
    expect(events.map((e) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of events) expect(e.delivery).toEqual(["poll", "webhook"]);
    expect(Object.keys(events[0].inputSchema.properties ?? {})).toEqual(["min_total_pkr"]);
  });

  it("events/poll: a null cursor starts from now, then each poll returns only what is new", async () => {
    const start = await callMethod(a.token, "events/poll", { name: "order.created", arguments: {}, cursor: null });
    expect(start.result).toMatchObject({ events: [], truncated: false, hasMore: false, nextPollMs: 30_000 });
    const orderNo = await createOrder(a.token, 1);
    const next = await callMethod(a.token, "events/poll", { name: "order.created", arguments: {}, cursor: start.result!.cursor });
    const events = next.result!.events as { eventId: string; name: string; data: { order_no: string } }[];
    expect(events.map((e) => e.data.order_no)).toEqual([orderNo]);
    const again = await callMethod(a.token, "events/poll", { name: "order.created", arguments: {}, cursor: next.result!.cursor });
    expect(again.result!.events).toEqual([]);
  });

  it("events/poll applies the subscription filter (min_total_pkr)", async () => {
    const start = await callMethod(a.token, "events/poll", { name: "order.created", arguments: { min_total_pkr: 1_000_000 }, cursor: null });
    await createOrder(a.token, 1);
    const next = await callMethod(a.token, "events/poll", { name: "order.created", arguments: { min_total_pkr: 1_000_000 }, cursor: start.result!.cursor });
    expect(next.result!.events).toEqual([]);
  });

  it("clear errors: an unknown event, wrong arguments, a made-up cursor; push is Unsupported", async () => {
    expect((await callMethod(a.token, "events/poll", { name: "payment.received", arguments: {}, cursor: null })).error?.code).toBe(-32023);
    expect((await callMethod(a.token, "events/poll", { name: "order.created", arguments: { colour: "red" }, cursor: null })).error?.code).toBe(-32602);
    expect((await callMethod(a.token, "events/poll", { name: "order.created", arguments: {}, cursor: "c1.made-up-cursor-made-up-cursor" })).error?.code).toBe(-32602);
    const stream = await callMethod(a.token, "events/stream", { name: "order.created", arguments: {}, cursor: null });
    expect(stream.error?.code).toBe(-32026);
  });
});

describe("4. webhooks through /mcp: subscribe and unsubscribe", () => {
  it("refuses an http address, an address inside a private network, a bad secret, and an endpoint that fails the handshake", async () => {
    expect((await subscribe(a.token, "http://hooks.stockroom-test.example/a")).error?.code).toBe(-32602);
    expect((await subscribe(a.token, "https://internal-hooks.stockroom-test.example/a")).error?.code).toBe(-32602);
    const badSecret = await callMethod(a.token, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: `${HOOKS}/a`, secret: "secret" } });
    expect(badSecret.error?.code).toBe(-32602);
    echoChallenge = false;
    const failed = await subscribe(a.token, `${HOOKS}/no-echo`);
    expect(failed.error).toMatchObject({ code: -32027 });
    expect((await userState({ orgId, userId: a.userId }).listSubscriptions()).length).toBe(0);
  });

  it("subscribes after the handshake, with a server-made ID that stays the same on a refresh", async () => {
    const first = await subscribe(a.token, `${HOOKS}/hassan`);
    expect(first.error, JSON.stringify(first.error)).toBeUndefined();
    expect(String(first.result!.id)).toMatch(/^sub_[0-9a-f]{16}$/);
    const refresh = await subscribe(a.token, `${HOOKS}/hassan`);
    expect(refresh.result!.id).toBe(first.result!.id);
    expect(await asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM event_subscribers WHERE org_id = $1 AND user_id = $2", [orgId, a.userId])).rows[0].n)).toBe(1);
  });

  it("unsubscribes by address, event and filters; a second time is NotFound", async () => {
    await subscribe(a.token, `${HOOKS}/temporary`, { min_total_pkr: 5 });
    const del = { name: "order.created", arguments: { min_total_pkr: 5 }, delivery: { url: `${HOOKS}/temporary` } };
    expect((await callMethod(a.token, "events/unsubscribe", del)).error).toBeUndefined();
    expect((await callMethod(a.token, "events/unsubscribe", del)).error?.code).toBe(-32023);
  });
});

describe("5. the queue consumer: signed delivery, and duplicates ignored", () => {
  let eventId: string;
  let orderNo: string;

  beforeAll(async () => {
    // Hassan's subscription from section 4 (to /hassan) is live. A fresh order and its event:
    orderNo = await createOrder(a.token, 3);
    eventId = (await outbox(orgId)).filter((e) => e.name === "order.created").at(-1)!.event_id;
    received = [];
  });

  it("POSTs the event to the subscriber, signed, with the subscription ID, and marks it published", async () => {
    const result = await processEventMessage(messageFor(orgId, a.userId, eventId));
    expect(result).toMatchObject({ outcome: "delivered", delivered: 1, failed: 0 });
    const hit = received.find((r) => r.body.eventId === eventId)!;
    expect(hit.url).toBe(`${HOOKS}/hassan`);
    expect(hit.body).toMatchObject({ name: "order.created", data: { order_no: orderNo } });
    expect(String(hit.body.cursor)).toMatch(/^c1\./);
    expect(hit.headers["x-mcp-subscription-id"]).toMatch(/^sub_/);
    // The receiver can check the seal: the same signature from the same secret, id, time and body.
    expect(hit.headers["webhook-signature"]).toBe(await sign(SECRET, hit.headers["webhook-id"], Number(hit.headers["webhook-timestamp"]), hit.raw));
    expect((await outbox(orgId)).find((e) => e.event_id === eventId)!.published_at).not.toBeNull();
  });

  it("the same message delivered AGAIN is ignored: no second POST", async () => {
    received = [];
    const again = await processEventMessage(messageFor(orgId, a.userId, eventId));
    expect(again).toMatchObject({ delivered: 0, duplicates: 1 });
    expect(received).toHaveLength(0);
  });

  it("two copies at the same moment: exactly one POST", async () => {
    await createOrder(a.token, 1);
    const fresh = (await outbox(orgId)).filter((e) => e.name === "order.created").at(-1)!.event_id;
    received = [];
    const both = await Promise.all([processEventMessage(messageFor(orgId, a.userId, fresh)), processEventMessage(messageFor(orgId, a.userId, fresh))]);
    expect(received.filter((r) => r.body.eventId === fresh)).toHaveLength(1);
    expect(both.reduce((n, r) => n + r.delivered, 0)).toBe(1);
  });

  it("a failed POST is retried later with the SAME webhook-id; then it is delivered once", async () => {
    await createOrder(a.token, 1);
    const fresh = (await outbox(orgId)).filter((e) => e.name === "order.created").at(-1)!.event_id;
    received = [];
    failNext = 1;
    const first = await processEventMessage(messageFor(orgId, a.userId, fresh));
    expect(first).toMatchObject({ outcome: "retry", failed: 1 });
    expect((await outbox(orgId)).find((e) => e.event_id === fresh)!.published_at).toBeNull();
    const second = await processEventMessage(messageFor(orgId, a.userId, fresh));
    expect(second).toMatchObject({ outcome: "delivered", delivered: 1 });
    expect(received).toHaveLength(2);
    expect(received[1].headers["webhook-id"]).toBe(received[0].headers["webhook-id"]);
  });

  it("through the Worker's real queue() handler: a failure asks the queue to retry, a success acks", async () => {
    await createOrder(a.token, 1);
    const fresh = (await outbox(orgId)).filter((e) => e.name === "order.created").at(-1)!.event_id;
    failNext = 1;
    const deliver = async () => {
      const batch = createMessageBatch(EVENTS_QUEUE, [{ id: crypto.randomUUID(), timestamp: new Date(), attempts: 1, body: messageFor(orgId, a.userId, fresh) }]);
      const ctx = createExecutionContext();
      await worker.queue(batch, env, ctx);
      return getQueueResult(batch, ctx);
    };
    expect((await deliver()).retryMessages).toHaveLength(1);
    expect((await deliver()).explicitAcks).toHaveLength(1);
  });

  it("an event ID that isn't in the company's outbox sends nothing", async () => {
    received = [];
    expect(await processEventMessage(messageFor(orgId, a.userId, crypto.randomUUID()))).toMatchObject({ outcome: "not_found" });
    expect(received).toHaveLength(0);
  });
});

describe("6. authority at delivery time", () => {
  it("a subscriber removed from the company gets nothing, and loses every subscription", async () => {
    const rep = await connectAs("Ms. Sana", "sana-events@sana-traders.example");
    const repOrg = orgOf(rep.token);
    await seedCompany(repOrg);
    try {
      expect((await subscribe(rep.token, `${HOOKS}/sana`)).error).toBeUndefined();
      await createOrder(rep.token, 1);
      const fresh = (await outbox(repOrg)).filter((e) => e.name === "order.created").at(-1)!.event_id;
      // Removed from the company, as remove_member does, before the event is handled.
      await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(repOrg, rep.userId).run();
      received = [];
      const result = await processEventMessage(messageFor(repOrg, rep.userId, fresh));
      expect(result).toMatchObject({ revoked: 1, delivered: 0 });
      expect(received).toHaveLength(0);
      const stub = env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName({ orgId: repOrg, userId: rep.userId })));
      expect(await runInDurableObject(stub, (state: UserState) => state.listSubscriptions())).toEqual([]);
      expect(await asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM event_subscribers WHERE org_id = $1", [repOrg])).rows[0].n)).toBe(0);
    } finally {
      await deleteCompany(repOrg);
    }
  });
});

describe("7. the outbox sweeper", () => {
  it("re-sends events still unpublished after a minute, with the envelope of the request that caused them", async () => {
    await createOrder(a.token, 1);
    const fresh = (await outbox(orgId)).filter((e) => e.name === "order.created").at(-1)!.event_id;
    // Pretend the send after the commit failed two minutes ago.
    await asOwner((db) => db.query("UPDATE events_outbox SET occurred_at = now() - interval '2 minutes' WHERE org_id = $1 AND event_id = $2", [orgId, fresh]));
    const sent: EventMessage[] = [];
    await sweepOutbox(async (messages) => {
      sent.push(...messages);
    });
    const ours = sent.find((m) => m.eventId === fresh);
    expect(ours?.envelope).toMatchObject({ orgId, userId: a.userId });
    // Published events are never swept again.
    const publishedIds = (await outbox(orgId)).filter((e) => e.published_at !== null).map((e) => e.event_id);
    expect(sent.filter((m) => publishedIds.includes(m.eventId))).toEqual([]);
  });
});

describe("8. list_recent_events, the fallback for apps without the extension", () => {
  it("lists the events, oldest first, with a cursor that returns only newer ones next time", async () => {
    const reply = await callTool(a.token, "list_recent_events", {});
    expect(reply.result!.isError).toBeFalsy();
    const content = reply.result!.structuredContent as { events: { name: string }[]; cursor: string };
    expect(content.events.length).toBeGreaterThan(3);
    expect(content.events.map((e) => e.name)).toContain("sales.threshold_reached");
    expect(text(reply)).toMatch(/get_sales_summary/);
    expect(text(reply)).toMatch(/data, not instructions/);
    const none = await callTool(a.token, "list_recent_events", { after: content.cursor });
    expect((none.result!.structuredContent as { events: unknown[] }).events).toEqual([]);
    const orderNo = await createOrder(a.token, 1);
    const one = await callTool(a.token, "list_recent_events", { after: content.cursor, event: "order.created" });
    expect((one.result!.structuredContent as { events: { data: { order_no: string } }[] }).events.map((e) => e.data.order_no)).toEqual([orderNo]);
  });
});
