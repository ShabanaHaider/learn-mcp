// Step 11: per-user state in a Cloudflare Durable Object (book lesson 17.4: the Worker keeps
// nothing in memory, so state that must survive between tool calls needs a shared place).
//
// ONE UserState object per signed-in person in a company. Its name is built by tenantObjectName()
// in src/tenant.ts from the VERIFIED company and user IDs, "org:<orgId>:user:<userId>", never from
// a tool argument. Every request for that name reaches the same object, wherever in the world the
// Worker copy runs, so the object always sees the latest data (strong consistency).
//
// It holds a few small things, in its own private storage:
//   "draft"   the draft order the person is building over several messages (add_to_draft,
//             view_draft, clear_draft, submit_draft). The real order is written to Neon only by
//             submit_draft; the draft itself is never business data.
//   "writes"  the times of the person's write-tool calls in the last minute: the rate limit.
//   "subscriptions"  (step 15) the person's EVENT WEBHOOK subscriptions: which event, with which
//             filters, to which https address, signed with which secret, and until when.
//   "deliveries"     (step 15) for each subscription, the IDs of the events already delivered and
//             the one being delivered right now, so a queue message delivered twice never POSTs twice,
//             and the last monthly target already sent (sales.threshold_reached is sent once).
//
// Why every method below is SYNCHRONOUS (no "await" between reading and writing): one object runs
// one piece of code at a time, and a method that never pauses can't be interleaved with another
// call. So two calls that arrive at the same moment are handled one after the other, and the
// second one sees the first one's write. That is what makes the rate limit exact.
//
// Accounting analogy: the object is one person's own desk tray. Only that person's papers go in
// it, one clerk handles the tray, one paper at a time, and nothing is lost when the office closes.
//
// The /mcp handler stays stateless (createMcpHandler, one fresh server per request). This object
// is APPLICATION state behind the verified user, not an MCP session: the old McpAgent pattern kept
// one Durable Object per MCP connection, which the 2026-07-28 spec no longer has.
import { DurableObject, env } from "cloudflare:workers";
import { tenantObjectName } from "./tenant";

// ---------------------------------------------------------------------------
// The rules, in one place
// ---------------------------------------------------------------------------
export const WRITE_LIMIT = 20; // write-tool calls per person...
export const WRITE_WINDOW_MS = 60_000; // ...in any rolling 60 seconds
// Step 16: reads were unlimited, so a stolen token or a runaway loop could scrape the whole company's
// data (and run up the database bill). Reading gets its own, much higher limit.
export const READ_LIMIT = 300; // read-tool calls per person in any rolling 60 seconds
export const DRAFT_IDLE_MS = 24 * 60 * 60 * 1000; // a draft not changed for 24 hours is cleared by the alarm
export const SUBMIT_LOCK_MS = 60_000; // how long a draft stays locked while submit_draft posts it
export const DRAFT_MAX_LINES = 25; // the same limits as create_order
export const DRAFT_MAX_QUANTITY = 10_000;

// ---------------------------------------------------------------------------
// What is stored
// ---------------------------------------------------------------------------
export interface DraftLine {
  product: string; // the catalogue's exact name (checked against Neon when it was added)
  quantity: number;
}

export interface Draft {
  draftId: string; // random; stored with the order in Neon, so a retried submit never posts twice
  customer: string | null;
  lines: DraftLine[];
  createdAt: number; // milliseconds since 1970 (Date.now())
  updatedAt: number; // the last change; the alarm clears the draft DRAFT_IDLE_MS after this
  submittingSince: number | null; // set while submit_draft is posting it (a lock), else null
}

export type WriteCheck =
  | { allowed: true; used: number; remaining: number }
  | { allowed: false; used: number; retryAfterSeconds: number; retryAt: string };

export type DraftResult = { ok: true; draft: Draft } | { ok: false; message: string };

// ---- Step 15: event webhook subscriptions -------------------------------------------
export const MAX_SUBSCRIPTIONS = 10; // per person: a limit, so one person can't make us POST without end
export const DELIVERED_MEMORY = 200; // how many delivered event IDs each subscription remembers
export const DELIVERY_LOCK_MS = 30_000; // how long a delivery in progress blocks a second copy

// The filters are plain values (numbers, text, true/false), so they can travel to and from the object.
export type SubscriptionArguments = Record<string, number | string | boolean>;

export interface EventSubscription {
  id: string; // "sub_" + a hash of (company, person, url, event, filters): the same on every refresh
  name: string; // the event type, such as order.created
  arguments: SubscriptionArguments; // the filters, already checked against the event's inputSchema
  url: string; // the https callback address, checked when it subscribed and before every delivery
  secret: string; // the client's whsec_ secret, used to sign every POST
  refreshBefore: number; // when it expires unless the client subscribes again (ms since 1970)
  createdAt: number;
}

interface DeliveryRecord {
  done: string[]; // event IDs delivered to this subscription, newest last
  inFlight: Record<string, { webhookId: string; lockedUntil: number }>; // being delivered, or failed and waiting for a retry
  lastThreshold: string | null; // "2026-12:250000": the last month + target sent here
}

export type DeliveryClaim =
  | { claim: "send"; webhookId: string; subscription: EventSubscription }
  | { claim: "already_delivered" | "in_flight" | "no_subscription" };

const DRAFT = "draft";
const WRITES = "writes";
const READS = "reads";
const SUBSCRIPTIONS = "subscriptions";
const DELIVERIES = "deliveries";

// ---------------------------------------------------------------------------
// The Durable Object class. Cloudflare creates an instance the first time a name is used, keeps
// it while requests arrive, and lets it sleep when they stop; its storage stays.
// ---------------------------------------------------------------------------
export class UserState extends DurableObject<Env> {
  // ---- the rate limit -------------------------------------------------------------
  // Called at the start of EVERY write tool. Counts this call if it is allowed; refuses it (and
  // counts nothing) if the person has already made WRITE_LIMIT write calls in the last minute.
  // A rolling window: the oldest call in the window decides when the next one is allowed.
  takeWriteSlot(): WriteCheck {
    const now = Date.now();
    const recent = this.recentWrites(now);
    if (recent.length >= WRITE_LIMIT) {
      const freeAt = recent[0] + WRITE_WINDOW_MS; // when the oldest call drops out of the window
      return {
        allowed: false,
        used: recent.length,
        retryAfterSeconds: Math.max(1, Math.ceil((freeAt - now) / 1000)),
        retryAt: new Date(freeAt).toISOString(),
      };
    }
    recent.push(now);
    this.ctx.storage.kv.put(WRITES, recent);
    this.scheduleCleanup();
    return { allowed: true, used: recent.length, remaining: WRITE_LIMIT - recent.length };
  }

  // Step 16: the same rolling window for READ tools (READ_LIMIT a minute), kept apart from the writes so
  // a busy reader can't use up the person's write allowance, or the other way round.
  takeReadSlot(): WriteCheck {
    const now = Date.now();
    const all = this.ctx.storage.kv.get<number[]>(READS) ?? [];
    const recent = all.filter((t) => t > now - WRITE_WINDOW_MS);
    if (recent.length >= READ_LIMIT) {
      const freeAt = recent[0] + WRITE_WINDOW_MS;
      return {
        allowed: false,
        used: recent.length,
        retryAfterSeconds: Math.max(1, Math.ceil((freeAt - now) / 1000)),
        retryAt: new Date(freeAt).toISOString(),
      };
    }
    recent.push(now);
    this.ctx.storage.kv.put(READS, recent);
    this.scheduleCleanup();
    return { allowed: true, used: recent.length, remaining: READ_LIMIT - recent.length };
  }

  // ---- the draft order -------------------------------------------------------------
  getDraft(): Draft | null {
    return this.ctx.storage.kv.get<Draft>(DRAFT) ?? null;
  }

  // Adds lines to the draft (a product already in it gets the quantities added together) and/or
  // sets the customer. Starts a new draft if there is none. The names were already checked against
  // the company's catalogue by the tool, so they arrive exactly as the catalogue spells them.
  addToDraft(change: { customer: string | null; lines: DraftLine[] }): DraftResult {
    const now = Date.now();
    const current = this.getDraft();
    if (current && this.isLocked(current, now)) return { ok: false, message: busyMessage(current) };
    const draft: Draft = current ?? {
      draftId: crypto.randomUUID(),
      customer: null,
      lines: [],
      createdAt: now,
      updatedAt: now,
      submittingSince: null,
    };
    const lines = draft.lines.map((l) => ({ ...l }));
    for (const add of change.lines) {
      const same = lines.find((l) => l.product.toLowerCase() === add.product.toLowerCase());
      if (same) same.quantity += add.quantity;
      else lines.push({ product: add.product, quantity: add.quantity });
    }
    if (lines.length > DRAFT_MAX_LINES) {
      return { ok: false, message: `A draft can have at most ${DRAFT_MAX_LINES} different products; this would make ${lines.length}. Nothing was changed.` };
    }
    const tooMany = lines.find((l) => l.quantity > DRAFT_MAX_QUANTITY);
    if (tooMany) {
      return {
        ok: false,
        message: `${tooMany.product} would reach ${tooMany.quantity} units, more than the ${DRAFT_MAX_QUANTITY.toLocaleString("en-US")} allowed on one line. Nothing was changed.`,
      };
    }
    const updated: Draft = { ...draft, customer: change.customer ?? draft.customer, lines, updatedAt: now, submittingSince: null };
    this.ctx.storage.kv.put(DRAFT, updated);
    this.scheduleCleanup();
    return { ok: true, draft: updated };
  }

  // Throws the draft away. Returns whether there was one.
  clearDraft(): { cleared: boolean; message?: string } {
    const current = this.getDraft();
    if (!current) return { cleared: false };
    if (this.isLocked(current, Date.now())) return { cleared: false, message: busyMessage(current) };
    this.ctx.storage.kv.delete(DRAFT);
    this.scheduleCleanup();
    return { cleared: true };
  }

  // submit_draft, part 1: check the draft is complete and LOCK it, so nothing changes it while the
  // order is being written to Neon. The lock ends by itself after SUBMIT_LOCK_MS, in case the
  // request that took it never came back (then a retry is safe, thanks to the draft ID).
  beginSubmit(): DraftResult {
    const now = Date.now();
    const draft = this.getDraft();
    if (!draft || draft.lines.length === 0) {
      return { ok: false, message: "There is no draft order to submit. Add products with add_to_draft first." };
    }
    if (!draft.customer) {
      return { ok: false, message: "The draft has no customer yet. Ask the user which customer it is for, set it with add_to_draft, then submit again." };
    }
    if (this.isLocked(draft, now)) return { ok: false, message: busyMessage(draft) };
    const locked: Draft = { ...draft, submittingSince: now };
    this.ctx.storage.kv.put(DRAFT, locked);
    return { ok: true, draft: locked };
  }

  // submit_draft, part 2: the order is saved in Neon, so the draft can go. Only the draft that was
  // submitted is removed (matched by its ID), never a newer one.
  finishSubmit(draftId: string): void {
    const draft = this.getDraft();
    if (draft?.draftId === draftId) this.ctx.storage.kv.delete(DRAFT);
    this.scheduleCleanup();
  }

  // submit_draft failed (a wrong name, the database down): unlock the draft so it can be fixed.
  cancelSubmit(draftId: string): void {
    const draft = this.getDraft();
    if (draft?.draftId === draftId) this.ctx.storage.kv.put(DRAFT, { ...draft, submittingSince: null });
  }

  // ---- step 15: event webhook subscriptions --------------------------------------------
  // The person's live subscriptions. Expired ones are removed on the way (with their records).
  listSubscriptions(): EventSubscription[] {
    return Object.values(this.liveSubscriptions(Date.now()));
  }

  // Adds a subscription, or refreshes it (same id = same company, person, url, event and filters).
  saveSubscription(subscription: EventSubscription): { ok: true; count: number } | { ok: false; max: number } {
    const subs = this.liveSubscriptions(Date.now());
    if (!subs[subscription.id] && Object.keys(subs).length >= MAX_SUBSCRIPTIONS) return { ok: false, max: MAX_SUBSCRIPTIONS };
    subs[subscription.id] = { ...subscription, createdAt: subs[subscription.id]?.createdAt ?? subscription.createdAt };
    this.ctx.storage.kv.put(SUBSCRIPTIONS, subs);
    this.scheduleCleanup();
    return { ok: true, count: Object.keys(subs).length };
  }

  // Removes one subscription. Returns whether it existed, and how many are left.
  removeSubscription(id: string): { removed: boolean; left: number } {
    const subs = this.liveSubscriptions(Date.now());
    const removed = id in subs;
    delete subs[id];
    this.writeSubscriptions(subs);
    this.scheduleCleanup();
    return { removed, left: Object.keys(subs).length };
  }

  // Removes every subscription: the person left the company (access revoked).
  dropAllSubscriptions(): number {
    const count = Object.keys(this.ctx.storage.kv.get<Record<string, EventSubscription>>(SUBSCRIPTIONS) ?? {}).length;
    this.ctx.storage.kv.delete(SUBSCRIPTIONS);
    this.ctx.storage.kv.delete(DELIVERIES);
    this.scheduleCleanup();
    return count;
  }

  // Before a POST: may this event go to this subscription now? Synchronous, so two copies of the same
  // queue message arriving at once are handled one after the other: the first gets "send", the second
  // "in_flight" (or "already_delivered" once the first finished). A retry after a failure reuses the
  // SAME webhook-id, as Standard Webhooks asks. thresholdKey ("2026-12:250000") is set only for
  // sales.threshold_reached: the same month and target is never sent to this subscription twice.
  claimDelivery(subscriptionId: string, eventId: string, thresholdKey: string | null = null): DeliveryClaim {
    const now = Date.now();
    const subscription = this.liveSubscriptions(now)[subscriptionId];
    if (!subscription) return { claim: "no_subscription" };
    const all = this.ctx.storage.kv.get<Record<string, DeliveryRecord>>(DELIVERIES) ?? {};
    const record = all[subscriptionId] ?? { done: [], inFlight: {}, lastThreshold: null };
    if (record.done.includes(eventId)) return { claim: "already_delivered" };
    if (thresholdKey !== null && record.lastThreshold === thresholdKey) return { claim: "already_delivered" };
    const current = record.inFlight[eventId];
    if (current && current.lockedUntil > now) return { claim: "in_flight" };
    const webhookId = current?.webhookId ?? newMessageId();
    record.inFlight[eventId] = { webhookId, lockedUntil: now + DELIVERY_LOCK_MS };
    all[subscriptionId] = record;
    this.ctx.storage.kv.put(DELIVERIES, all);
    return { claim: "send", webhookId, subscription };
  }

  // After the POST: remember it as delivered, or unlock it for the queue's retry (same webhook-id).
  finishDelivery(subscriptionId: string, eventId: string, delivered: boolean, thresholdKey: string | null = null): void {
    const all = this.ctx.storage.kv.get<Record<string, DeliveryRecord>>(DELIVERIES) ?? {};
    const record = all[subscriptionId];
    if (!record) return;
    if (delivered) {
      delete record.inFlight[eventId];
      record.done = [...record.done.filter((id) => id !== eventId), eventId].slice(-DELIVERED_MEMORY);
      if (thresholdKey !== null) record.lastThreshold = thresholdKey;
    } else if (record.inFlight[eventId]) {
      record.inFlight[eventId].lockedUntil = 0;
    }
    all[subscriptionId] = record;
    this.ctx.storage.kv.put(DELIVERIES, all);
  }

  // ---- the alarm: clean-up ----------------------------------------------------------
  // Cloudflare wakes the object at the time set with setAlarm(), even if nobody has called it for
  // a day. It clears a draft left unchanged for DRAFT_IDLE_MS and forgets old write times. When
  // nothing is left, the object's storage is emptied, so an idle person costs nothing to keep.
  async alarm(): Promise<void> {
    const now = Date.now();
    const draft = this.getDraft();
    if (draft && now - draft.updatedAt >= DRAFT_IDLE_MS) {
      this.ctx.storage.kv.delete(DRAFT);
      console.log(JSON.stringify({ event: "draft_expired", object: this.ctx.id.toString() })); // no names or products in logs
    }
    this.recentWrites(now); // drops write times older than the window
    this.recentReads(now); // step 16: and the same for read times
    this.liveSubscriptions(now); // step 15: drops subscriptions the client stopped refreshing
    if (!this.getDraft() && !this.ctx.storage.kv.get(WRITES) && !this.ctx.storage.kv.get(READS) && !this.ctx.storage.kv.get(SUBSCRIPTIONS)) {
      await this.ctx.storage.deleteAll(); // nothing left: the object holds no data at all
      return;
    }
    this.scheduleCleanup();
  }

  // ---- helpers ------------------------------------------------------------------------
  // The write times still inside the window, oldest first. Saves the trimmed list (or removes it).
  private recentWrites(now: number): number[] {
    const all = this.ctx.storage.kv.get<number[]>(WRITES) ?? [];
    const recent = all.filter((t) => t > now - WRITE_WINDOW_MS);
    if (recent.length !== all.length) {
      if (recent.length > 0) this.ctx.storage.kv.put(WRITES, recent);
      else this.ctx.storage.kv.delete(WRITES);
    }
    return recent;
  }

  private recentReads(now: number): number[] {
    const all = this.ctx.storage.kv.get<number[]>(READS) ?? [];
    const recent = all.filter((t) => t > now - WRITE_WINDOW_MS);
    if (recent.length !== all.length) {
      if (recent.length > 0) this.ctx.storage.kv.put(READS, recent);
      else this.ctx.storage.kv.delete(READS);
    }
    return recent;
  }

  // Step 15: the subscriptions not yet expired. Expired ones (and their delivery records) are removed.
  private liveSubscriptions(now: number): Record<string, EventSubscription> {
    const all = this.ctx.storage.kv.get<Record<string, EventSubscription>>(SUBSCRIPTIONS) ?? {};
    const live = Object.fromEntries(Object.entries(all).filter(([, sub]) => sub.refreshBefore > now));
    if (Object.keys(live).length !== Object.keys(all).length) this.writeSubscriptions(live);
    return live;
  }

  // Saves the subscriptions (or removes the key when none are left), and forgets the delivery
  // records of subscriptions that are gone.
  private writeSubscriptions(subs: Record<string, EventSubscription>): void {
    if (Object.keys(subs).length > 0) this.ctx.storage.kv.put(SUBSCRIPTIONS, subs);
    else this.ctx.storage.kv.delete(SUBSCRIPTIONS);
    const deliveries = this.ctx.storage.kv.get<Record<string, DeliveryRecord>>(DELIVERIES);
    if (!deliveries) return;
    const kept = Object.fromEntries(Object.entries(deliveries).filter(([id]) => id in subs));
    if (Object.keys(kept).length > 0) this.ctx.storage.kv.put(DELIVERIES, kept);
    else this.ctx.storage.kv.delete(DELIVERIES);
  }

  private isLocked(draft: Draft, now: number): boolean {
    return draft.submittingSince !== null && now - draft.submittingSince < SUBMIT_LOCK_MS;
  }

  // One alarm per object, so it is set for the earliest thing that needs tidying: the draft's
  // expiry, the moment the last write time leaves the window, or (step 15) the moment the first
  // subscription expires. setAlarm replaces any earlier alarm. (Its promise is not awaited:
  // Cloudflare holds back the reply until storage, alarm included, is safely written.)
  private scheduleCleanup(): void {
    const draft = this.getDraft();
    const writes = this.ctx.storage.kv.get<number[]>(WRITES) ?? [];
    const reads = this.ctx.storage.kv.get<number[]>(READS) ?? [];
    const subs = Object.values(this.ctx.storage.kv.get<Record<string, EventSubscription>>(SUBSCRIPTIONS) ?? {});
    const times = [
      draft ? draft.updatedAt + DRAFT_IDLE_MS : null,
      writes.length > 0 ? writes[writes.length - 1] + WRITE_WINDOW_MS : null,
      reads.length > 0 ? reads[reads.length - 1] + WRITE_WINDOW_MS : null,
      ...subs.map((sub) => sub.refreshBefore),
    ].filter((t): t is number => t !== null);
    if (times.length === 0) void this.ctx.storage.deleteAlarm();
    else void this.ctx.storage.setAlarm(Math.min(...times));
  }
}

// A Standard Webhooks message ID: "msg_" + random characters (never made from the event ID).
function newMessageId(): string {
  return "msg_" + crypto.randomUUID().replace(/-/g, "");
}

function busyMessage(draft: Draft): string {
  const free = new Date((draft.submittingSince ?? Date.now()) + SUBMIT_LOCK_MS).toISOString().slice(11, 19);
  return `The draft is being submitted right now, so it can't change. Wait a moment, then call view_draft to see whether the order was created (the lock ends by ${free} UTC at the latest).`;
}

// ---------------------------------------------------------------------------
// The ONLY way the tools reach an object: from the tenant context (verified token + database).
// ---------------------------------------------------------------------------
export function userState(tenant: { orgId: string; userId: string }): DurableObjectStub<UserState> {
  const name = tenantObjectName(tenant); // org:<orgId>:user:<userId>
  return env.USER_STATE.get(env.USER_STATE.idFromName(name));
}

// ===========================================================================
// Step 20: the COMPANY'S USAGE METER (one Durable Object per company)
// ===========================================================================
// Named "org:<orgId>:company" by tenantObjectName(tenant, "company"): from the verified company ID alone, never from
// tool input, so one company's usage can never be counted against another's. (It lives in this file because
// ARCHITECTURE.md rule R4 says only this module builds Durable Object names.)
//
// It holds two small things:
//   "usage"  how many units the company has used this calendar month (UTC), and which month that is
//   "plan"   a copy of the company's plan (name, monthly units, background jobs) for 60 seconds, so most calls
//            don't have to ask Neon. The Stripe webhook replaces it the moment a plan changes.
//
// Why the count is EXACT: take() has no "await" between reading and writing, and an object runs one piece of
// code at a time. Twenty calls at the same moment are handled one after the other, and the 11th of the last 10
// units is refused. A count in Neon or KV could not promise that (book lesson 17.9).
//
// Accounting picture: the meter on the wall. It does not know prices; the plan says how many units a month
// are paid for, and the meter says how many have been used.
export const PLAN_CACHE_MS = 60_000;

export interface PlanInfo {
  code: string; // free, pro or team
  name: string;
  monthlyUnits: number;
  backgroundJobs: boolean;
  priceUsdCents: number;
}

export type TakeResult = { allowed: true; used: number } | { allowed: false; used: number };
export interface UsageReading {
  month: string; // "2026-12"
  used: number;
}

const USAGE = "usage";
const PLAN = "plan";
const monthOf = (now: number): string => new Date(now).toISOString().slice(0, 7);

export class CompanyUsage extends DurableObject<Env> {
  private reading(now: number): UsageReading {
    const stored = this.ctx.storage.kv.get<UsageReading>(USAGE);
    // A new month starts from zero. The old month's number is simply replaced.
    return stored && stored.month === monthOf(now) ? stored : { month: monthOf(now), used: 0 };
  }

  // Counts `units` if the company still has them this month; refuses (and counts nothing) if not.
  take(units: number, monthlyUnits: number, now: number = Date.now()): TakeResult {
    const current = this.reading(now);
    if (current.used + units > monthlyUnits) return { allowed: false, used: current.used };
    const next = { month: current.month, used: current.used + units };
    this.ctx.storage.kv.put(USAGE, next);
    return { allowed: true, used: next.used };
  }

  // How much has been used this month, without counting anything.
  read(now: number = Date.now()): UsageReading {
    return this.reading(now);
  }

  // The remembered plan, or null when it is older than 60 seconds or was cleared.
  cachedPlan(now: number = Date.now()): PlanInfo | null {
    const stored = this.ctx.storage.kv.get<{ plan: PlanInfo; at: number }>(PLAN);
    return stored && now - stored.at < PLAN_CACHE_MS ? stored.plan : null;
  }

  cachePlan(plan: PlanInfo | null, now: number = Date.now()): void {
    if (plan) this.ctx.storage.kv.put(PLAN, { plan, at: now });
    else this.ctx.storage.kv.delete(PLAN);
  }
}

export function companyUsage(tenant: { orgId: string }): DurableObjectStub<CompanyUsage> {
  const name = tenantObjectName({ orgId: tenant.orgId, userId: "" }, "company"); // org:<orgId>:company
  return env.COMPANY_USAGE.get(env.COMPANY_USAGE.idFromName(name));
}
