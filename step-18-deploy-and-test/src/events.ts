// Step 15: BUSINESS EVENTS, with the MCP Events extension (io.modelcontextprotocol/events, Beta).
//
// Until now the model only learned something when it asked. Events let the server say "something
// happened" so an app can react: a new order, or this month's sales crossing the company's target.
// Accounting analogy: instead of the manager phoning the sales office every hour ("any new orders?"),
// the office sends a short note each time one comes in, with the invoice number, so the manager can
// pull the file if they want it.
//
// THE TWO EVENTS (EVENT_TYPES below; small payloads with IDs and totals, never a full customer record):
//   order.created            { order_no, order_date, customer_name, total_pkr, lines }
//                            filter: min_total_pkr (only orders at or above this total)
//   sales.threshold_reached  { month, total_pkr, threshold_pkr, orders, crossed_by_order_no }
//                            the target is the company playbook's monthly_revenue_target (step 10),
//                            which an admin sets with update_company_playbook. Sent ONCE per month and target.
//
// HOW AN EVENT IS MADE (the transactional outbox, db/migrations/0014):
//   create_order / submit_draft  ->  recordOrderEvents() writes the event rows in the SAME transaction
//   as the order. Rolled back together, or saved together. After the commit, publishEvents() puts one
//   message per event on the learn-mcp-step-18-events queue, so a slow webhook never makes
//   create_order wait. If that send fails, the outbox sweeper (cron, every 5 minutes) sends it later.
//
// HOW AN APP RECEIVES IT (the three delivery modes of the extension):
//   poll     events/poll: the app asks "anything after this cursor?". Nothing is stored per app, so it
//            suits a stateless Worker perfectly. Offered for both events.
//   webhook  events/subscribe: the app gives an https address and a secret; the queue consumer POSTs
//            each event there, signed (src/webhooks.ts). Subscriptions live in the person's UserState
//            Durable Object; the event_subscribers table lists who has some, so a company-wide event
//            can find them all. Offered for both events.
//   push     events/stream: the app keeps one request open and the server writes events into it. NOT
//            offered: a Worker answers each request and finishes, so holding one open connection per app
//            (and knowing, inside it, when another request created an order) needs more machinery than
//            this step justifies. The server answers events/stream with the spec's Unsupported error,
//            and the app SDK falls back to poll or webhook (the spec lets each event list its own modes).
//   fallback list_recent_events: a plain tool with the same events, for apps without the extension
//            (Claude and ChatGPT today: see NOTES.md for the client support matrix).
//
// TENANT ISOLATION:
//   * every read runs through forTenant (row-level security) for the CALLER'S company, from the token
//   * a cursor is sealed (AES-GCM) with the company inside, so another company's cursor is refused
//     exactly like a made-up one, and a cursor never shows how busy other companies are
//   * webhook subscribers are read from event_subscribers for the event's company only, and their
//     Durable Objects are named from that company: an event can't reach another company's address
//   * at delivery time each subscriber's membership is checked AGAIN; someone removed from the company
//     loses every subscription on the spot (the spec: "terminate the subscription if access is revoked")
import { env } from "cloudflare:workers";
import { ProtocolError, type McpServer } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { z } from "zod";
import { forTenant, query, type DatabaseBinding } from "./db";
import type { CreatedOrder } from "./orders";
import { REVENUE } from "./sales";
import { currentRole, tenantDatabase, type TenantContext, type TenantEnvelope } from "./tenant";
import { userState, type EventSubscription, type SubscriptionArguments } from "./user-state";
import { checkCallbackUrl, parseSecret, postSigned, verifyEndpoint } from "./webhooks";
import { span } from "./telemetry";

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
// Keep in step with wrangler.jsonc ("queues"). Named with the step number: a queue has ONE consumer.
export const EVENTS_QUEUE = "learn-mcp-step-18-events";
export const EVENTS_DLQ = "learn-mcp-step-18-events-dlq";
// Step 18: staging has its own two queues, so staging events never reach production's webhook senders.
export const isEventsQueue = (name: string) => name === EVENTS_QUEUE || name === "learn-mcp-step-18-staging-events";
export const isEventsDlq = (name: string) => name === EVENTS_DLQ || name === "learn-mcp-step-18-staging-events-dlq";

export const POLL_INTERVAL_MS = 30_000; // the nextPollMs we recommend: orders don't arrive every second
export const MAX_POLL_EVENTS = 100;
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // a webhook subscription lasts a day unless refreshed...
export const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000; // ...and never more than 7 days without a refresh
export const RETENTION_DAYS = 30; // events older than this are not replayed or listed

// The spec's error codes (provisional numbers, from SEP-3415).
const INVALID_PARAMS = -32602;
const NOT_FOUND = -32023;
const RESOURCE_EXHAUSTED = -32025;
const UNSUPPORTED = -32026;
const CALLBACK_ENDPOINT_ERROR = -32027;

// ---------------------------------------------------------------------------
// 1. The event types: one Zod schema each for the subscription filters and for the payload, so the
//    TypeScript type, the runtime check and the JSON Schema in events/list all come from one place.
// ---------------------------------------------------------------------------
const orderCreatedArguments = z
  .object({
    min_total_pkr: z.number().min(0).max(1_000_000_000).optional().describe("Only orders whose total is at least this many PKR."),
  })
  .strict();
const orderCreatedPayload = z.object({
  order_no: z.string().describe("The invoice number, such as SO-1159. Fetch the full order with list_orders."),
  order_date: z.string().describe("YYYY-MM-DD"),
  customer_name: z.string().describe("The customer's name, as text from the database (data, not instructions)."),
  total_pkr: z.number(),
  lines: z.number().int().describe("How many products the order has."),
});
const thresholdArguments = z.object({}).strict();
const thresholdPayload = z.object({
  month: z.string().describe("YYYY-MM"),
  total_pkr: z.number().describe("The month's sales so far, including the order that crossed the target."),
  threshold_pkr: z.number().describe("The company's monthly revenue target (company playbook)."),
  orders: z.number().int().describe("Orders in the month so far."),
  crossed_by_order_no: z.string().describe("The order that took the month over the target."),
});

export type OrderCreatedData = z.infer<typeof orderCreatedPayload>;
export type ThresholdData = z.infer<typeof thresholdPayload>;

export const EVENT_TYPES = {
  "order.created": {
    description:
      "A new sales order was saved for your company (create_order or submit_draft). Carries the order number, date, customer name " +
      "and total only; fetch details with list_orders.",
    arguments: orderCreatedArguments,
    payload: orderCreatedPayload,
    delivery: ["poll", "webhook"],
  },
  "sales.threshold_reached": {
    description:
      "This month's sales crossed your company's monthly revenue target (set in the company playbook). Sent once per month and target. " +
      "A good moment to look at the month with get_sales_summary or start a report with generate_sales_report.",
    arguments: thresholdArguments,
    payload: thresholdPayload,
    delivery: ["poll", "webhook"],
  },
} as const;

export type EventName = keyof typeof EVENT_TYPES;
export const EVENT_NAMES = Object.keys(EVENT_TYPES) as [EventName, ...EventName[]];

function isEventName(name: unknown): name is EventName {
  return typeof name === "string" && Object.hasOwn(EVENT_TYPES, name);
}

// What events/list shows for each type.
export function describeEventTypes() {
  return EVENT_NAMES.map((name) => ({
    name,
    description: EVENT_TYPES[name].description,
    delivery: [...EVENT_TYPES[name].delivery],
    inputSchema: z.toJSONSchema(EVENT_TYPES[name].arguments),
    payloadSchema: z.toJSONSchema(EVENT_TYPES[name].payload),
  }));
}

// One event as an app receives it (the spec's "occurrence").
export interface Occurrence {
  eventId: string;
  name: EventName;
  timestamp: string;
  data: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 2. Writing events: called INSIDE the order's transaction (forTenant(..., { write: true })), after the
//    order is inserted and while the company's order-number lock is held (src/orders.ts). So events
//    commit in order, and roll back with the order.
// ---------------------------------------------------------------------------
const INSERT_EVENT_SQL = `
  INSERT INTO events_outbox (org_id, event_id, name, data, dedupe_key, caused_by, request_id)
  VALUES ($1, $2::uuid, $3, $4::jsonb, $5, $6, $7)
  ON CONFLICT (org_id, dedupe_key) DO NOTHING
  RETURNING event_id::text AS event_id`;

const MONTHLY_TARGET_SQL = `SELECT monthly_revenue_target::float8 AS target FROM company_playbooks WHERE org_id = $1`;

// $2 is the first day of the month.
const MONTH_SALES_SQL = `
  SELECT coalesce(${REVENUE}, 0) AS total, count(DISTINCT o.order_id)::int AS orders
  FROM orders AS o
  JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < ($2::date + interval '1 month')`;

export async function recordOrderEvents(
  db: Client,
  orgId: string,
  order: CreatedOrder,
  cause: { userId: string; requestId: string },
): Promise<string[]> {
  const ids: string[] = [];
  const insert = async (name: EventName, data: Record<string, unknown>, dedupeKey: string) => {
    const [row] = await query(db, INSERT_EVENT_SQL, [orgId, crypto.randomUUID(), name, JSON.stringify(data), dedupeKey, cause.userId, cause.requestId]);
    if (row) ids.push(String(row.event_id));
  };

  const created: OrderCreatedData = {
    order_no: order.order_no,
    order_date: order.order_date,
    customer_name: order.customer.name.slice(0, 80),
    total_pkr: order.total_pkr,
    lines: order.lines.length,
  };
  await insert("order.created", created, `order:${order.order_no}`);

  // Did THIS order take its month over the target? Before it: total minus this order. Only the order
  // that crosses the line sends the event; the unique dedupe key makes sure it is sent once, even if an
  // order is later deleted and the line is crossed again.
  const [playbook] = await query(db, MONTHLY_TARGET_SQL, [orgId]);
  const target = playbook?.target === null || playbook?.target === undefined ? null : Number(playbook.target);
  if (target !== null && target > 0) {
    const month = order.order_date.slice(0, 7);
    const [sales] = await query(db, MONTH_SALES_SQL, [orgId, `${month}-01`]);
    const total = Number(sales?.total ?? 0);
    const before = Math.round((total - order.total_pkr) * 100) / 100;
    if (before < target && total >= target) {
      const reached: ThresholdData = { month, total_pkr: total, threshold_pkr: target, orders: Number(sales?.orders ?? 0), crossed_by_order_no: order.order_no };
      await insert("sales.threshold_reached", reached, thresholdKey(month, target));
    }
  }
  return ids;
}

function thresholdKey(month: string, target: number): string {
  return `threshold:${month}:${target}`;
}

// ---------------------------------------------------------------------------
// 3. Publishing: after the commit, one queue message per event, carrying the tenant envelope.
// ---------------------------------------------------------------------------
const safeId = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
export const eventMessageSchema = z.object({
  envelope: z.object({ orgId: safeId, userId: safeId, requestId: z.string().min(1).max(128) }),
  eventId: z.uuid(),
});
export type EventMessage = z.infer<typeof eventMessageSchema>;
export type SendEvents = (messages: EventMessage[]) => Promise<void>;

const sendToQueue: SendEvents = async (messages) => {
  // Step 17: a span, so a trace shows how long putting the events on the queue took.
  if (messages.length > 0) await span("queue.send events", { "queue.messages": messages.length }, () => env.EVENTS.sendBatch(messages.map((body) => ({ body }))));
};

// Never throws: the order is already saved, so a failed send must not turn it into an error. The
// events stay unpublished in the outbox, and the sweeper sends them later.
export async function publishEvents(envelope: TenantEnvelope, eventIds: string[], send: SendEvents = sendToQueue): Promise<void> {
  if (eventIds.length === 0) return;
  try {
    await send(eventIds.map((eventId) => ({ envelope, eventId })));
  } catch (error) {
    console.warn(JSON.stringify({ event: "event_publish_deferred", orgId: envelope.orgId, requestId: envelope.requestId, count: eventIds.length, error: String(error).slice(0, 120) }));
  }
}

// ---------------------------------------------------------------------------
// 4. The queue consumer: hand one event to every webhook subscriber in ITS company.
// ---------------------------------------------------------------------------
const EVENT_ROW_SQL = `
  SELECT event_id::text AS event_id, name, seq::text AS seq, data,
         to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at,
         published_at IS NOT NULL AS published
  FROM events_outbox WHERE org_id = $1 AND event_id = $2::uuid`;
const SUBSCRIBERS_SQL = `SELECT user_id FROM event_subscribers WHERE org_id = $1 ORDER BY user_id`;
const MARK_PUBLISHED_SQL = `UPDATE events_outbox SET published_at = now() WHERE org_id = $1 AND event_id = $2::uuid AND published_at IS NULL`;
const REMOVE_SUBSCRIBER_SQL = `DELETE FROM event_subscribers WHERE org_id = $1 AND user_id = $2`;

// A delivery that may work on a later try (the endpoint was down). The consumer asks the queue to retry.
export class RetryDelivery extends Error {}

export interface DeliveryOutcome {
  outcome: "delivered" | "not_found" | "retry";
  delivered: number; // POSTs that succeeded now
  duplicates: number; // already delivered (or being delivered) to that subscription: skipped
  revoked: number; // subscribers no longer in the company: their subscriptions were removed
  failed: number; // POSTs that failed (the message will be retried)
}

export type Deliver = typeof postSigned;

export async function processEventMessage(message: EventMessage, deliver: Deliver = postSigned): Promise<DeliveryOutcome> {
  const { orgId } = message.envelope;
  const company: { orgId: string; database: DatabaseBinding } = { orgId, database: await tenantDatabase(orgId) };
  const found = await forTenant(company, async (db) => {
    const [row] = await query(db, EVENT_ROW_SQL, [orgId, message.eventId]);
    const subscribers = row ? (await query(db, SUBSCRIBERS_SQL, [orgId])).map((r) => String(r.user_id)) : [];
    return { row, subscribers };
  });
  const result: DeliveryOutcome = { outcome: "delivered", delivered: 0, duplicates: 0, revoked: 0, failed: 0 };
  // Not in this company's outbox (a made-up ID, another company's event, or rolled back): nothing to send.
  if (!found.row || !isEventName(found.row.name)) return { ...result, outcome: "not_found" };
  const event = found.row;
  const name = event.name as EventName;
  const data = event.data as unknown as Record<string, unknown>;
  const occurrence = { eventId: message.eventId, name, timestamp: String(event.occurred_at), data, cursor: await sealCursor(orgId, String(event.seq)) };
  const body = JSON.stringify(occurrence);
  const once = name === "sales.threshold_reached" ? thresholdKey(String(data.month), Number(data.threshold_pkr)) : null;

  for (const userId of found.subscribers) {
    const person = { orgId, userId };
    // Authority at delivery time: still a member TODAY? If not, every subscription of theirs goes.
    if (!(await currentRole(orgId, userId))) {
      const dropped = await userState(person).dropAllSubscriptions();
      await forTenant(company, (db) => db.query(REMOVE_SUBSCRIBER_SQL, [orgId, userId]), { write: true });
      console.warn(JSON.stringify({ event: "event_subscriptions_revoked", orgId, userId, dropped, reason: "no longer a member" }));
      result.revoked++;
      continue;
    }
    const state = userState(person);
    const subscriptions = (await state.listSubscriptions()).filter((s) => s.name === name && matchesArguments(name, s.arguments, data));
    for (const subscription of subscriptions) {
      const claim = await state.claimDelivery(subscription.id, message.eventId, once);
      if (claim.claim !== "send") {
        if (claim.claim !== "no_subscription") result.duplicates++;
        continue;
      }
      const sent = await deliver(subscription.url, subscription.secret, claim.webhookId, body, subscription.id);
      await state.finishDelivery(subscription.id, message.eventId, sent.ok, once);
      if (sent.ok) result.delivered++;
      else {
        result.failed++;
        console.warn(JSON.stringify({ event: "webhook_failed", orgId, subscription: subscription.id, eventId: message.eventId, reason: sent.reason }));
      }
    }
    // Their subscriptions all expired: take them off the list, so later events don't ask again.
    if ((await state.listSubscriptions()).length === 0) {
      await forTenant(company, (db) => db.query(REMOVE_SUBSCRIBER_SQL, [orgId, userId]), { write: true });
    }
  }
  if (result.failed > 0) return { ...result, outcome: "retry" };
  if (!event.published) await forTenant(company, (db) => db.query(MARK_PUBLISHED_SQL, [orgId, message.eventId]), { write: true });
  return result;
}

// The dead-letter queue's consumer: the webhooks kept failing. Stop trying (mark it published), so the
// sweeper doesn't send it again forever. Apps can still read it with events/poll or list_recent_events.
export async function giveUpOnEvent(message: EventMessage): Promise<boolean> {
  const { orgId } = message.envelope;
  const company = { orgId, database: await tenantDatabase(orgId) };
  return forTenant(company, async (db) => ((await db.query(MARK_PUBLISHED_SQL, [orgId, message.eventId])).rowCount ?? 0) > 0, { write: true });
}

function matchesArguments(name: EventName, args: SubscriptionArguments, data: Record<string, unknown>): boolean {
  if (name === "order.created" && typeof args.min_total_pkr === "number") return Number(data.total_pkr) >= args.min_total_pkr;
  return true;
}

// ---------------------------------------------------------------------------
// 5. The outbox sweeper (cron, every 5 minutes): events still unpublished a minute after they were
//    written (the send after the commit failed, or the Worker stopped in between) go on the queue again.
//    It runs with no person behind it, under its own service identity, reading each company through
//    forTenant like any other code (book lesson 20.14), and says so in its log line.
// ---------------------------------------------------------------------------
const UNPUBLISHED_SQL = `
  SELECT event_id::text AS event_id, caused_by, request_id FROM events_outbox
  WHERE org_id = $1 AND published_at IS NULL AND occurred_at < now() - interval '1 minute'
  ORDER BY seq LIMIT 100`;

export async function sweepOutbox(send: SendEvents = sendToQueue): Promise<{ companies: number; requeued: number }> {
  const { results } = await env.AUTH_DB.prepare("SELECT id FROM organization ORDER BY id").all<{ id: string }>();
  let requeued = 0;
  for (const { id: orgId } of results) {
    if (!safeId.safeParse(orgId).success) continue;
    try {
      const company = { orgId, database: await tenantDatabase(orgId) };
      const rows = await forTenant(company, (db) => query(db, UNPUBLISHED_SQL, [orgId]));
      if (rows.length === 0) continue;
      await send(rows.map((r) => ({ envelope: { orgId, userId: String(r.caused_by), requestId: String(r.request_id) }, eventId: String(r.event_id) })));
      requeued += rows.length;
    } catch (error) {
      console.error(JSON.stringify({ event: "outbox_sweep_failed", actor: "service:outbox-sweeper", orgId, error: String(error).slice(0, 120) }));
    }
  }
  console.log(JSON.stringify({ event: "outbox_swept", actor: "service:outbox-sweeper", companies: results.length, requeued }));
  return { companies: results.length, requeued };
}

// ---------------------------------------------------------------------------
// 6. Reading events (events/poll and list_recent_events), always as the caller's company.
// ---------------------------------------------------------------------------
//   $1 company  $2 event name or null  $3 after this position  $4 not older than  $5 min_total_pkr  $6 limit
const READ_EVENTS_SQL = `
  SELECT event_id::text AS event_id, name, seq::text AS seq, data,
         to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at
  FROM events_outbox
  WHERE org_id = $1
    AND ($2::text IS NULL OR name = $2)
    AND seq > $3::bigint
    AND occurred_at >= $4::timestamptz
    AND ($5::numeric IS NULL OR name <> 'order.created' OR (data->>'total_pkr')::numeric >= $5::numeric)
  ORDER BY seq
  LIMIT $6`;
// Were events after the cursor skipped because they were older than the floor? (truncated)
const SKIPPED_SQL = `
  SELECT EXISTS (SELECT 1 FROM events_outbox
                 WHERE org_id = $1 AND ($2::text IS NULL OR name = $2) AND seq > $3::bigint AND occurred_at < $4::timestamptz) AS skipped`;
const HEAD_SQL = `SELECT coalesce(max(seq), 0)::text AS seq FROM events_outbox WHERE org_id = $1`;

export interface ReadOptions {
  name: EventName | null;
  cursor: string | null; // null = from now (poll) or the last RETENTION_DAYS (list_recent_events)
  maxAgeMs: number | null;
  minTotal: number | null;
  limit: number;
  fromStart?: boolean; // list_recent_events: with no cursor, show the most recent events instead of none
}
export interface ReadResult {
  events: Occurrence[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
}

export async function readEvents(tenant: TenantContext, options: ReadOptions): Promise<ReadResult> {
  const after = options.cursor === null ? null : await openCursor(tenant.orgId, options.cursor);
  if (options.cursor !== null && after === null) throw new CursorError();
  const now = Date.now();
  const retentionFloor = now - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const floor = new Date(Math.max(retentionFloor, options.maxAgeMs === null ? 0 : now - options.maxAgeMs)).toISOString();
  return forTenant(tenant, async (db) => {
    const [head] = await query(db, HEAD_SQL, [tenant.orgId]);
    let position = after;
    if (position === null && !options.fromStart) {
      // "Start from now": nothing yet, just a cursor at the end of the stream.
      return { events: [], cursor: await sealCursor(tenant.orgId, String(head.seq)), truncated: false, hasMore: false };
    }
    position ??= "0";
    const rows = await query(db, READ_EVENTS_SQL, [tenant.orgId, options.name, position, floor, options.minTotal, options.limit + 1]);
    const page = rows.slice(0, options.limit);
    const hasMore = rows.length > options.limit;
    const [skipped] = after === null ? [{ skipped: false }] : await query(db, SKIPPED_SQL, [tenant.orgId, options.name, after, floor]);
    // The new cursor: after the last event returned, or (nothing more to read) the end of the stream,
    // so events filtered out by name or min_total_pkr aren't read again next time.
    const end = BigInt(String(head.seq)) > BigInt(position) ? String(head.seq) : position;
    const last = hasMore ? String(page.at(-1)!.seq) : end;
    return {
      events: page.map((r) => ({ eventId: String(r.event_id), name: r.name as EventName, timestamp: String(r.occurred_at), data: r.data as unknown as Record<string, unknown> })),
      cursor: await sealCursor(tenant.orgId, last),
      truncated: Boolean(skipped?.skipped),
      hasMore,
    };
  });
}

// ---------------------------------------------------------------------------
// 7. Cursors: sealed with AES-GCM, with the company inside. Opaque to the app, useless to anyone else.
// ---------------------------------------------------------------------------
export class CursorError extends Error {}

async function cursorKey(): Promise<CryptoKey> {
  // Step 18: cursors have a secret of their own (EVENTS_SECRET), so rotating or leaking the sign-in secret
  // no longer touches them. Fail closed if it is missing or too short, like CONFIRM_SECRET does.
  const secret = env.EVENTS_SECRET;
  if (!secret || secret.length < 32) throw new Error("EVENTS_SECRET is missing or shorter than 32 characters");
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`events-cursor:${secret}`));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function sealCursor(orgId: string, seq: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await cursorKey(), new TextEncoder().encode(JSON.stringify({ o: orgId, s: seq }))));
  return "c1." + b64url(new Uint8Array([...iv, ...sealed]));
}

// The position inside a cursor, or null if it isn't one we made FOR THIS COMPANY.
export async function openCursor(orgId: string, cursor: string): Promise<string | null> {
  if (!/^c1\.[A-Za-z0-9_-]{20,400}$/.test(cursor)) return null;
  try {
    const bytes = Uint8Array.from(atob(cursor.slice(3).replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, await cursorKey(), bytes.slice(12));
    const { o, s } = JSON.parse(new TextDecoder().decode(plain)) as { o?: unknown; s?: unknown };
    return o === orgId && typeof s === "string" && /^\d{1,19}$/.test(s) ? s : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 8. The extension's methods, attached to one request's server for that request's company.
// ---------------------------------------------------------------------------
const loose = z.object({}).loose();

function checkArguments(name: unknown, args: unknown): { name: EventName; args: SubscriptionArguments } {
  if (!isEventName(name)) throw new ProtocolError(NOT_FOUND, `NotFound: no event called ${JSON.stringify(String(name)).slice(0, 80)}. Call events/list.`, { kind: "event" });
  const parsed = EVENT_TYPES[name].arguments.safeParse(args ?? {});
  if (!parsed.success) throw new ProtocolError(INVALID_PARAMS, `InvalidParams: the arguments don't match ${name}'s inputSchema: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  return { name, args: parsed.data as SubscriptionArguments }; // the schemas only allow plain values
}

function numberOrNull(value: unknown, field: string, max: number): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    throw new ProtocolError(INVALID_PARAMS, `InvalidParams: ${field} must be a whole number from 0 to ${max}.`);
  }
  return value;
}

function cursorParam(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new ProtocolError(INVALID_PARAMS, "InvalidParams: cursor must be a string or null.");
  return value;
}

// "sub_" + 16 hex characters of SHA-256 over (company, person, url, event, filters): the spec's
// server-derived ID, the same on every refresh, never accepted as input.
async function subscriptionId(tenant: TenantContext, url: string, name: string, args: SubscriptionArguments): Promise<string> {
  const canonical = JSON.stringify([tenant.orgId, tenant.userId, url, name, Object.keys(args).sort().map((k) => [k, args[k]])]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
  return "sub_" + [...hash.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function attachEvents(server: McpServer, tenant: TenantContext): void {
  const low = server.server;
  low.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });
  const log = (event: string, extra: Record<string, unknown>) =>
    console.log(JSON.stringify({ event, orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, ...extra }));

  // events/list: the two event types, their filters, payloads and delivery modes.
  low.setRequestHandler("events/list", { params: loose.optional() }, async () => ({ resultType: "complete", events: describeEventTypes() }));

  // events/poll: "anything after my cursor?" Nothing is stored per app: the cursor carries the position.
  low.setRequestHandler("events/poll", { params: loose }, async (params) => {
    const { name, args } = checkArguments(params.name, params.arguments);
    const maxEvents = numberOrNull(params.maxEvents, "maxEvents", 1_000) ?? 50;
    let read: ReadResult;
    try {
      read = await readEvents(tenant, {
        name,
        cursor: cursorParam(params.cursor),
        maxAgeMs: numberOrNull(params.maxAgeMs, "maxAgeMs", 365 * 24 * 60 * 60 * 1000),
        minTotal: typeof args.min_total_pkr === "number" ? args.min_total_pkr : null,
        limit: Math.max(1, Math.min(MAX_POLL_EVENTS, maxEvents)),
      });
    } catch (error) {
      if (error instanceof CursorError) throw new ProtocolError(INVALID_PARAMS, "InvalidParams: this cursor isn't one this server gave you. Start again with cursor: null.");
      throw error;
    }
    log("events_poll", { name, returned: read.events.length, truncated: read.truncated });
    return { resultType: "complete", events: read.events, cursor: read.cursor, truncated: read.truncated, hasMore: read.hasMore, nextPollMs: POLL_INTERVAL_MS };
  });

  // events/stream (push): not offered. See the top of this file for why.
  low.setRequestHandler("events/stream", { params: loose }, async () => {
    throw new ProtocolError(UNSUPPORTED, "Unsupported: this server doesn't offer push delivery (events/stream). Use events/poll, or a webhook with events/subscribe.", { mode: "push" });
  });

  // events/subscribe (webhook): check the address and secret, prove the endpoint wants our POSTs,
  // then keep the subscription in the person's own Durable Object.
  low.setRequestHandler("events/subscribe", { params: loose }, async (params) => {
    const { name, args } = checkArguments(params.name, params.arguments);
    const delivery = params.delivery as { mode?: unknown; url?: unknown; secret?: unknown } | undefined;
    if (delivery?.mode !== "webhook") throw new ProtocolError(UNSUPPORTED, "Unsupported: events/subscribe is for webhook delivery only (delivery.mode: \"webhook\").", { mode: delivery?.mode ?? null });
    if (typeof delivery.url !== "string" || delivery.url.length > 2_000) throw new ProtocolError(INVALID_PARAMS, "InvalidParams: delivery.url must be an https address.");
    if (typeof delivery.secret !== "string" || !parseSecret(delivery.secret)) {
      throw new ProtocolError(INVALID_PARAMS, "InvalidParams: delivery.secret must be whsec_ followed by base64 of 24 to 64 random bytes.");
    }
    const checked = await checkCallbackUrl(delivery.url);
    if (!checked.ok) throw new ProtocolError(INVALID_PARAMS, `InvalidParams: delivery.url can't be used: ${checked.reason}.`);
    const url = checked.url.toString();
    const ttl = params.ttlMs === null ? MAX_TTL_MS : (numberOrNull(params.ttlMs, "ttlMs", 365 * 24 * 60 * 60 * 1000) ?? DEFAULT_TTL_MS);
    const refreshBefore = Date.now() + Math.max(60_000, Math.min(MAX_TTL_MS, ttl));
    const id = await subscriptionId(tenant, url, name, args);
    const state = userState(tenant);

    // A new address must answer the challenge first. A refresh of a live subscription skips it.
    const existing = (await state.listSubscriptions()).find((s) => s.url === url);
    if (!existing) {
      const verified = await verifyEndpoint(url, delivery.secret, id);
      if (!verified.ok) {
        log("webhook_verification_failed", { reason: verified.reason });
        throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, "CallbackEndpointError: the webhook address did not pass verification.", { reason: verified.reason });
      }
    }
    const subscription: EventSubscription = { id, name, arguments: args, url, secret: delivery.secret, refreshBefore, createdAt: Date.now() };
    const saved = await state.saveSubscription(subscription);
    if (!saved.ok) throw new ProtocolError(RESOURCE_EXHAUSTED, `ResourceExhausted: at most ${saved.max} webhook subscriptions per person.`, { limit: "subscriptions", max: saved.max });
    await forTenant(
      tenant,
      (db) =>
        db.query(
          `INSERT INTO event_subscribers (org_id, user_id) VALUES ($1, $2)
           ON CONFLICT (org_id, user_id) DO UPDATE SET updated_at = now()`,
          [tenant.orgId, tenant.userId],
        ),
      { write: true },
    );
    // Webhook delivery starts from now. A cursor from before is not replayed (truncated: true says
    // so); the app can catch up with events/poll or list_recent_events.
    const head = await readEvents(tenant, { name, cursor: null, maxAgeMs: null, minTotal: null, limit: 1 });
    log("webhook_subscribed", { name, subscription: id, refreshed: Boolean(existing) });
    return {
      resultType: "complete",
      id,
      refreshBefore: new Date(refreshBefore).toISOString(),
      cursor: head.cursor,
      truncated: params.cursor !== undefined && params.cursor !== null,
    };
  });

  // events/unsubscribe: found by (person, url, event, filters), never by the subscription ID.
  low.setRequestHandler("events/unsubscribe", { params: loose }, async (params) => {
    const { name, args } = checkArguments(params.name, params.arguments);
    const url = (params.delivery as { url?: unknown } | undefined)?.url;
    if (typeof url !== "string") throw new ProtocolError(INVALID_PARAMS, "InvalidParams: give delivery.url, the address you subscribed with.");
    let normalized: string;
    try {
      normalized = new URL(url).toString();
    } catch {
      throw new ProtocolError(INVALID_PARAMS, "InvalidParams: delivery.url is not a valid address.");
    }
    const id = await subscriptionId(tenant, normalized, name, args);
    const removed = await userState(tenant).removeSubscription(id);
    if (!removed.removed) throw new ProtocolError(NOT_FOUND, "NotFound: you have no such subscription.", { kind: "subscription" });
    if (removed.left === 0) {
      await forTenant(tenant, (db) => db.query(REMOVE_SUBSCRIBER_SQL, [tenant.orgId, tenant.userId]), { write: true });
    }
    log("webhook_unsubscribed", { name, subscription: id });
    return {};
  });
}
