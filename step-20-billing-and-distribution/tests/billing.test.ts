// Step 20's tests: plans, usage limits and Stripe, one group per way billing could be tricked.
//
//   1. the price list         three plans, and the connector can read them but not change them
//   2. the plan check         every tool call is counted, a limit refuses with a way forward, free tools still work
//   3. upgrading              only an admin can; the answer is a Stripe link (or a URL-mode elicitation), never a card form
//   4. the webhook            a forged or old stamp is refused; the company comes from OUR record, never from metadata;
//                             the same event twice changes the plan once; a late event can't undo a newer one
//   5. races                  twenty calls at the same moment can't go past the limit
//   6. cancellation           a cancelled plan stops queued imports and running reports at their next check
//   7. tenant isolation       one company's usage never counts against another's
//
// Stripe itself is never called: the tests' Stripe key starts with sk_test_mock, which makes src/stripe.ts return a
// fake Checkout session, and the tests sign their own webhook calls with the test webhook secret.
import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import worker from "../src/index";
import { backgroundJobsAllowed, BACKGROUND_TOOLS, FREE_TOOLS, HEAVY_COST, TOOL_COST } from "../src/billing";
import { importStatus, ORDER_IMPORTS_QUEUE, readImportCsv, startImport, type ImportMessage, type ImportRow } from "../src/imports";
import { SIGNATURE_TOLERANCE_SECONDS, verifyStripeSignature } from "../src/stripe";
import { TOOL_POLICY } from "../src/security";
import { companyUsage } from "../src/user-state";
import { tenantObjectName, type TenantContext } from "../src/tenant";
import {
  browserPost,
  callTool,
  callToolRaw,
  connectAs,
  connectWithCookie,
  send,
  mcpRequest,
  signUp,
  type Connected,
  type RpcReply,
} from "./oauth";
import { asConnector, asOwner, deleteCompany, errorCode, orgOf, seedCompany } from "./db";

const content = (reply: RpcReply) => reply.result!.structuredContent as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const text = (reply: RpcReply) => reply.result!.content![0].text;
const WEBHOOK_SECRET = env.STRIPE_WEBHOOK_SECRET;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const usageOf = (orgId: string) => companyUsage({ orgId });

// Puts a company on a plan the way the webhook leaves it, and clears the 60-second copy of the plan.
async function setPlan(orgId: string, code: "free" | "pro" | "team"): Promise<void> {
  await asOwner((db) =>
    db.query(
      `INSERT INTO company_billing (org_id, plan_code) VALUES ($1, $2)
       ON CONFLICT (org_id) DO UPDATE SET plan_code = excluded.plan_code, last_event_created = 0`,
      [orgId, code],
    ),
  );
  await usageOf(orgId).cachePlan(null);
}

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
async function stamp(body: string, secret = WEBHOOK_SECRET, t = Math.floor(Date.now() / 1000)): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `t=${t},v1=${hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`)))}`;
}

// A client that can show a form AND open a link (URL mode), as the spec asks it to say in every request.
const URL_CAPS = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {}, url: {} } },
};
function callToolWithElicitation(token: string, name: string, args: Record<string, unknown>, retry?: { inputResponses: Record<string, unknown>; requestState: string }) {
  return mcpRequest(token, "tools/call", { name, arguments: args, _meta: URL_CAPS, ...(retry ?? {}) }, name);
}

let eventCounter = 0;
const newEventId = () => `evt_test_${crypto.randomUUID().replace(/-/g, "")}_${eventCounter++}`;

type EventOptions = { id?: string; created?: number; extra?: Record<string, unknown> };
const completed = (sessionId: string, o: EventOptions = {}) => ({
  id: o.id ?? newEventId(),
  type: "checkout.session.completed",
  created: o.created ?? Math.floor(Date.now() / 1000),
  data: { object: { id: sessionId, mode: "subscription", payment_status: "paid", customer: "cus_test_1", subscription: `sub_test_${sessionId.slice(-12)}`, ...o.extra } },
});
const cancelledSubscription = (subscriptionId: string, o: EventOptions = {}) => ({
  id: o.id ?? newEventId(),
  type: "customer.subscription.deleted",
  created: o.created ?? Math.floor(Date.now() / 1000),
  data: { object: { id: subscriptionId, status: "canceled" } },
});

async function webhook(event: unknown, header?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = JSON.stringify(event);
  const response = await send("/stripe/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": header ?? (await stamp(body)) },
    body,
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

// Asks for a Checkout page as an admin and returns its session ID (read back from the server's own record).
async function checkoutFor(who: Connected, plan: "pro" | "team"): Promise<{ sessionId: string; url: string }> {
  const reply = await callTool(who.token, "upgrade_plan", { plan });
  const url = String(content(reply).checkout_url);
  return { url, sessionId: url.split("/").pop()! };
}

const billingOf = (orgId: string) =>
  asOwner(async (db) => (await db.query("SELECT plan_code, stripe_subscription_id FROM company_billing WHERE org_id = $1", [orgId])).rows[0] as { plan_code: string; stripe_subscription_id: string | null } | undefined);

let a: Connected; // admin of company A
let aMember: Connected; // an ordinary member of company A
let b: Connected; // admin of company B
let aOrg: string;
let bOrg: string;
let oldProPrice: string | null;
let oldTeamPrice: string | null;

async function addMember(admin: Connected, adminOrg: string, email: string, name: string): Promise<Connected> {
  const invite = await callTool(admin.token, "invite_member", { email });
  const id = new URL(String(content(invite).accept_link)).searchParams.get("id")!;
  const cookie = await signUp(name, email);
  expect((await browserPost(cookie, "/api/auth/organization/accept-invitation", { invitationId: id })).status).toBe(200);
  return connectWithCookie(cookie, adminOrg);
}

beforeAll(async () => {
  a = await connectAs("Aamir", "aamir@billing-a.example");
  b = await connectAs("Bilal", "bilal@billing-b.example");
  aOrg = orgOf(a.token);
  bOrg = orgOf(b.token);
  aMember = await addMember(a, aOrg, "member@billing-a.example", "Member A");
  // upgrade_plan needs a Stripe price on the plan. Use made-up ones, and put the real ones back afterwards.
  const prices = await asOwner(async (db) => (await db.query("SELECT code, stripe_price_id FROM plans WHERE code IN ('pro', 'team')")).rows);
  oldProPrice = prices.find((r) => r.code === "pro")?.stripe_price_id ?? null;
  oldTeamPrice = prices.find((r) => r.code === "team")?.stripe_price_id ?? null;
  await asOwner((db) => db.query("UPDATE plans SET stripe_price_id = 'price_test' || code WHERE code IN ('pro', 'team')"));
});
afterAll(async () => {
  await asOwner(async (db) => {
    await db.query("UPDATE plans SET stripe_price_id = $1 WHERE code = 'pro'", [oldProPrice]);
    await db.query("UPDATE plans SET stripe_price_id = $1 WHERE code = 'team'", [oldTeamPrice]);
  });
  await deleteCompany(aOrg);
  await deleteCompany(bOrg);
});

// ---------------------------------------------------------------------------
describe("1. the price list", () => {
  it("has free, pro and team, with growing allowances, and only paid plans include background jobs", async () => {
    const plans = await asConnector(async (db) => (await db.query("SELECT code, monthly_units, background_jobs FROM plans ORDER BY monthly_units")).rows);
    expect(plans.map((p) => p.code)).toEqual(["free", "pro", "team"]);
    expect(plans.map((p) => p.background_jobs)).toEqual([false, true, true]);
    expect(plans[0].monthly_units).toBeLessThan(plans[1].monthly_units);
    expect(plans[1].monthly_units).toBeLessThan(plans[2].monthly_units);
  });

  it("the connector can read the price list but not change a limit, and cannot delete a payment record", async () => {
    expect(await errorCode(() => asConnector((db) => db.query("UPDATE plans SET monthly_units = 1000000 WHERE code = 'free'")))).toBe("42501");
    expect(await errorCode(() => asConnector((db) => db.query("DELETE FROM company_billing WHERE org_id = $1", [aOrg])))).toBe("42501");
  });

  it("every tool's cost is known: free tools are never counted, heavy tools cost more than one call", () => {
    for (const name of FREE_TOOLS) expect(TOOL_POLICY[name], name).toBeDefined();
    for (const name of BACKGROUND_TOOLS) expect(TOOL_COST[name], name).toBe(HEAVY_COST);
    expect(HEAVY_COST).toBeGreaterThan(1);
  });
});

// ---------------------------------------------------------------------------
describe("2. the plan check on every call", () => {
  it("counts each call, and get_my_plan itself is free", async () => {
    await setPlan(aOrg, "free");
    const before = (await usageOf(aOrg).read()).used;
    await callTool(a.token, "describe_schema", {});
    await callTool(a.token, "describe_schema", {});
    expect((await usageOf(aOrg).read()).used).toBe(before + 2);
    const plan = await callTool(a.token, "get_my_plan", {});
    expect(content(plan).plan).toMatchObject({ code: "free", monthly_units: 100, background_jobs: false });
    expect(content(plan).usage.used).toBe(before + 2); // looking at the meter doesn't move it
    expect((await usageOf(aOrg).read()).used).toBe(before + 2);
  });

  it("at the limit a call is refused with a clear message and a way forward, and nothing is done", async () => {
    await setPlan(aOrg, "free");
    const { used } = await usageOf(aOrg).read();
    await usageOf(aOrg).take(100 - used, 100); // use up the rest of the month
    const refused = await callTool(a.token, "describe_schema", {});
    expect(refused.result!.isError).toBe(true);
    expect(text(refused)).toMatch(/Plan limit reached: the Free plan allows 100 usage units a month and your company has used 100/);
    expect(text(refused)).toMatch(/call upgrade_plan.*OUTSIDE the chat/); // an admin is told how
    expect((await usageOf(aOrg).read()).used).toBe(100); // a refused call is not counted

    const memberRefused = await callTool(aMember.token, "describe_schema", {});
    expect(text(memberRefused)).toMatch(/ask a company admin to upgrade/); // a member is told who can
    // The ways out stay open: the meter, the plan list of companies, and upgrading itself.
    expect((await callTool(a.token, "get_my_plan", {})).result!.isError).toBeFalsy();
    expect(content(await callTool(a.token, "get_my_plan", {})).usage).toMatchObject({ used: 100, remaining: 0, percent_used: 100 });
    expect((await callTool(a.token, "list_my_companies", {})).result!.isError).toBeFalsy();
  });

  it("a new month starts from zero", async () => {
    const stub = usageOf(bOrg);
    expect(await stub.take(5, 10, Date.UTC(2026, 0, 31))).toMatchObject({ allowed: true, used: 5 });
    expect(await stub.take(6, 10, Date.UTC(2026, 0, 31))).toMatchObject({ allowed: false, used: 5 });
    expect(await stub.take(6, 10, Date.UTC(2026, 1, 1))).toMatchObject({ allowed: true, used: 6 }); // February
  });

  it("the free plan doesn't include background jobs: a report or an import is refused before anything starts", async () => {
    await setPlan(bOrg, "free");
    const report = await callTool(b.token, "start_sales_report", { year: 2025 });
    expect(report.result!.isError).toBe(true);
    expect(text(report)).toMatch(/Free plan doesn't include background jobs/);
    const imported = await callTool(b.token, "bulk_import_orders", { csv: "order_date,customer,product,quantity\n2025-01-01,A,B,1" });
    expect(text(imported)).toMatch(/doesn't include background jobs/);
  });

  it("a heavy call on a paid plan asks first, and says how much of the month it uses", async () => {
    await setPlan(bOrg, "pro");
    const first = (await (await callToolWithElicitation(b.token, "start_sales_report", { year: 2025 })).json()) as { result?: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(first.result).toMatchObject({ resultType: "input_required" });
    expect(first.result!.inputRequests.confirm.params.message).toMatch(/use 25 of your company's 2000 usage units for the month \(1%\)/);
    // Asking is not charged: only the confirmed call is.
    expect((await usageOf(bOrg).read()).used).toBe(0);
  });

  it("an ordinary call on a big plan asks nothing", async () => {
    await setPlan(bOrg, "team");
    const reply = await callTool(b.token, "describe_schema", {});
    expect(reply.result!.isError).toBeFalsy();
  });
});

// ---------------------------------------------------------------------------
describe("3. upgrading", () => {
  it("a member who isn't an admin is refused, and no Checkout session is made", async () => {
    await setPlan(aOrg, "free");
    const before = (await asOwner((db) => db.query("SELECT count(*)::int AS n FROM billing_checkout_sessions WHERE org_id = $1", [aOrg]))).rows[0].n;
    const reply = await callToolRaw(aMember.token, "upgrade_plan", { plan: "pro" });
    expect(reply.result!.isError).toBe(true);
    expect(text(reply)).toMatch(/Forbidden \(403\)/);
    const after = (await asOwner((db) => db.query("SELECT count(*)::int AS n FROM billing_checkout_sessions WHERE org_id = $1", [aOrg]))).rows[0].n;
    expect(after).toBe(before);
  });

  it("an admin gets a Stripe link (the plain fallback) and the session is recorded against THEIR company", async () => {
    const reply = await callTool(a.token, "upgrade_plan", { plan: "pro" });
    expect(reply.result!.isError).toBeFalsy();
    const url = String(content(reply).checkout_url);
    expect(url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(text(reply)).toMatch(/Never ask for card details/);
    const sessionId = url.split("/").pop()!;
    const [row] = (await asOwner((db) => db.query("SELECT org_id, plan_code, created_by FROM billing_checkout_sessions WHERE session_id = $1", [sessionId]))).rows;
    expect(row).toMatchObject({ org_id: aOrg, plan_code: "pro", created_by: a.userId });
    // Asking for a link doesn't change the plan: only the webhook does.
    expect((await billingOf(aOrg))?.plan_code).toBe("free");
  });

  it("from a client with elicitation the link comes as a URL-mode elicitation, and coming back changes nothing by itself", async () => {
    const first = (await (await callToolWithElicitation(a.token, "upgrade_plan", { plan: "team" })).json()) as { result?: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(first.result).toMatchObject({ resultType: "input_required" });
    const request = first.result!.inputRequests.checkout;
    expect(request.method).toBe("elicitation/create");
    expect(request.params.mode).toBe("url");
    expect(request.params.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(request.params.requestedSchema).toBeUndefined(); // no form fields: nothing to type in the chat, least of all a card number
    expect(first.result!.requestState).toMatch(/^v1\./);

    // The person comes back. Nothing is created again, and without Stripe's webhook the plan has not changed.
    const countBefore = (await asOwner((db) => db.query("SELECT count(*)::int AS n FROM billing_checkout_sessions WHERE org_id = $1", [aOrg]))).rows[0].n;
    const back = (await (
      await callToolWithElicitation(a.token, "upgrade_plan", { plan: "team" }, { inputResponses: { checkout: { action: "accept" } }, requestState: String(first.result!.requestState) })
    ).json()) as { result?: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(back.result!.content[0].text).toMatch(/Stripe has not confirmed a payment yet/);
    const countAfter = (await asOwner((db) => db.query("SELECT count(*)::int AS n FROM billing_checkout_sessions WHERE org_id = $1", [aOrg]))).rows[0].n;
    expect(countAfter).toBe(countBefore);
    expect((await billingOf(aOrg))?.plan_code).toBe("free");
  });

  it("a state sealed for one plan can't be reused for another, or by another person", async () => {
    const first = (await (await callToolWithElicitation(a.token, "upgrade_plan", { plan: "team" })).json()) as { result?: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    const state = String(first.result!.requestState);
    const other = (await (await callToolWithElicitation(a.token, "upgrade_plan", { plan: "pro" }, { inputResponses: { checkout: { action: "accept" } }, requestState: state })).json()) as { result?: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(other.result!.isError).toBe(true);
    const stolen = (await (await callToolWithElicitation(b.token, "upgrade_plan", { plan: "team" }, { inputResponses: { checkout: { action: "accept" } }, requestState: state })).json()) as { result?: unknown; error?: unknown };
    expect(JSON.stringify(stolen)).not.toMatch(/Stripe has not confirmed/); // refused, not answered
  });
});

// ---------------------------------------------------------------------------
describe("4. the webhook", () => {
  it("refuses a missing, forged, wrong-secret or old signature, and changes nothing", async () => {
    const event = completed("cs_test_whatever");
    const body = JSON.stringify(event);
    expect((await webhook(event, "")).status).toBe(400);
    expect((await webhook(event, "t=1,v1=deadbeef")).status).toBe(400);
    expect((await webhook(event, await stamp(body, "whsec_someone_elses_secret"))).status).toBe(400);
    const old = Math.floor(Date.now() / 1000) - SIGNATURE_TOLERANCE_SECONDS - 60;
    expect((await webhook(event, await stamp(body, WEBHOOK_SECRET, old))).status).toBe(400); // a captured notice can't be replayed later
    // The body was changed after signing:
    expect((await webhook(event, (await stamp(body)).replace(/v1=./, "v1=0"))).status).toBe(400);
  });

  it("checks the signature as Stripe documents it (unit)", async () => {
    const body = '{"id":"evt_1"}';
    const t = 1_700_000_000;
    const header = await stamp(body, "whsec_x", t);
    expect(await verifyStripeSignature(body, header, "whsec_x", t + 10)).toBe(true);
    expect(await verifyStripeSignature(body + " ", header, "whsec_x", t + 10)).toBe(false);
    expect(await verifyStripeSignature(body, header, "whsec_y", t + 10)).toBe(false);
    expect(await verifyStripeSignature(body, header, "whsec_x", t + SIGNATURE_TOLERANCE_SECONDS + 1)).toBe(false);
    expect(await verifyStripeSignature(body, null, "whsec_x", t)).toBe(false);
  });

  it("a paid session upgrades the company that asked for it, and get_my_plan shows it at once", async () => {
    await setPlan(aOrg, "free");
    const { sessionId } = await checkoutFor(a, "pro");
    const result = await webhook(completed(sessionId));
    expect(result).toEqual({ status: 200, body: { outcome: "applied" } });
    expect((await billingOf(aOrg))?.plan_code).toBe("pro");
    expect(content(await callTool(a.token, "get_my_plan", {})).plan).toMatchObject({ code: "pro", monthly_units: 2000, background_jobs: true });
  });

  it("a session recorded for company A can't change company B's plan, even when its metadata names B", async () => {
    await setPlan(aOrg, "free");
    await setPlan(bOrg, "free");
    const { sessionId } = await checkoutFor(a, "team");
    const attack = completed(sessionId, { extra: { metadata: { org_id: bOrg, orgId: bOrg }, client_reference_id: bOrg } });
    expect((await webhook(attack)).body).toEqual({ outcome: "applied" });
    expect((await billingOf(aOrg))?.plan_code).toBe("team"); // A: the company the slip names
    expect((await billingOf(bOrg))?.plan_code).toBe("free"); // B: untouched
  });

  it("an event for a session we never made is acknowledged and changes nothing", async () => {
    await setPlan(bOrg, "free");
    const result = await webhook(completed("cs_test_never_made_by_us"));
    expect(result).toEqual({ status: 200, body: { outcome: "unknown_company" } });
    expect((await billingOf(bOrg))?.plan_code).toBe("free");
  });

  it("an unpaid session changes nothing", async () => {
    await setPlan(aOrg, "free");
    const { sessionId } = await checkoutFor(a, "pro");
    const result = await webhook(completed(sessionId, { extra: { payment_status: "unpaid" } }));
    expect(result.body).toEqual({ outcome: "ignored" });
    expect((await billingOf(aOrg))?.plan_code).toBe("free");
  });

  it("the same event delivered twice (one after the other, and at the same moment) changes the plan once", async () => {
    await setPlan(aOrg, "free");
    const { sessionId } = await checkoutFor(a, "pro");
    const event = completed(sessionId);
    expect((await webhook(event)).body).toEqual({ outcome: "applied" });
    expect((await webhook(event)).body).toEqual({ outcome: "duplicate" });

    const { sessionId: second } = await checkoutFor(a, "team");
    const twin = completed(second);
    const both = await Promise.all([webhook(twin), webhook(twin)]);
    expect(both.map((r) => r.body.outcome).sort()).toEqual(["applied", "duplicate"]);
    const rows = (await asOwner((db) => db.query("SELECT count(*)::int AS n FROM stripe_events WHERE event_id = $1", [twin.id]))).rows;
    expect(rows[0].n).toBe(1);
  });

  it("an older event arriving after a newer one doesn't undo it", async () => {
    await setPlan(aOrg, "free");
    const now = Math.floor(Date.now() / 1000);
    const { sessionId } = await checkoutFor(a, "pro");
    const { sessionId: late } = await checkoutFor(a, "team");
    expect((await webhook(completed(sessionId, { created: now }))).body).toEqual({ outcome: "applied" }); // pro, at time `now`
    expect((await webhook(completed(late, { created: now - 60 }))).body).toEqual({ outcome: "stale" }); // team, sent a minute BEFORE it
    expect((await billingOf(aOrg))?.plan_code).toBe("pro");
  });

  it("a cancellation returns the company to free, and it stays there when an older upgrade event turns up later", async () => {
    await setPlan(aOrg, "free");
    const now = Math.floor(Date.now() / 1000);
    const { sessionId } = await checkoutFor(a, "pro");
    await webhook(completed(sessionId, { created: now }));
    const subscription = (await billingOf(aOrg))!.stripe_subscription_id!;
    expect(subscription).toMatch(/^sub_test_/);
    expect((await webhook(cancelledSubscription(subscription, { created: now + 30 }))).body).toEqual({ outcome: "applied" });
    expect((await billingOf(aOrg))?.plan_code).toBe("free");
    const { sessionId: replay } = await checkoutFor(a, "pro");
    expect((await webhook(completed(replay, { created: now + 10 }))).body).toEqual({ outcome: "stale" });
    expect((await billingOf(aOrg))?.plan_code).toBe("free");
  });

  it("the webhook can't be called without the narrow lookup finding a record: the connector can't list sessions", async () => {
    // With no company and no stripe ID set, forced row-level security shows the connector nothing.
    const rows = await asConnector(async (db) => (await db.query("SELECT session_id FROM billing_checkout_sessions")).rows);
    expect(rows).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe("5. races", () => {
  it("twenty calls at the same moment can't go past the limit: exactly the units that are left are used", async () => {
    const c = await connectAs("Chloe", "chloe@billing-c.example");
    const cOrg = orgOf(c.token);
    try {
      await setPlan(cOrg, "free");
      await usageOf(cOrg).take(90, 100); // ten units left
      const replies = await Promise.all(Array.from({ length: 20 }, () => callTool(c.token, "describe_schema", {})));
      const ok = replies.filter((r) => !r.result!.isError).length;
      const refused = replies.filter((r) => r.result!.isError && /Plan limit reached/.test(text(r))).length;
      expect({ ok, refused }).toEqual({ ok: 10, refused: 10 });
      expect((await usageOf(cOrg).read()).used).toBe(100);
    } finally {
      await deleteCompany(cOrg);
    }
  });
});

// ---------------------------------------------------------------------------
describe("6. a cancellation stops queued work", () => {
  const cleanUp: string[] = [];
  afterAll(async () => {
    for (const orgId of cleanUp) await deleteCompany(orgId);
  });

  const contextFor = (person: Connected, orgId: string): TenantContext => ({
    orgId,
    userId: person.userId,
    role: "admin",
    tier: "shared",
    database: "HYPERDRIVE",
    clientId: "test",
    requestId: crypto.randomUUID(),
  });
  const csv = (n: number) =>
    ["order_date,customer,product,quantity", ...Array.from({ length: n }, (_, i) => `2025-01-${String((i % 27) + 1).padStart(2, "0")},Lahore Traders,Basmati Rice 5kg,1`)].join("\n");
  async function deliver(messages: ImportMessage[]) {
    const batch = createMessageBatch(ORDER_IMPORTS_QUEUE, messages.map((body) => ({ id: crypto.randomUUID(), timestamp: new Date(), attempts: 1, body })));
    const ctx = createExecutionContext();
    await worker.queue(batch, env, ctx);
    return getQueueResult(batch, ctx);
  }
  const orderCount = (orgId: string) => asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n as number);

  it("a subscription cancelled while an import waits in the queue: the remaining batches are refused, not written", async () => {
    const person = await connectAs("Importer", "importer@billing-d.example");
    const orgId = orgOf(person.token);
    cleanUp.push(orgId);
    await seedCompany(orgId);
    await setPlan(orgId, "pro");
    // Give the company a subscription, so Stripe's cancellation notice can find it.
    await asOwner((db) => db.query("UPDATE company_billing SET stripe_subscription_id = $2 WHERE org_id = $1", [orgId, `sub_test_${orgId.replace(/[^A-Za-z0-9]/g, "").slice(0, 20)}`]));
    const subscription = (await billingOf(orgId))!.stripe_subscription_id!;

    const tenant = contextFor(person, orgId);
    let held: ImportMessage[] = [];
    const started = await startImport(tenant, readImportCsv(csv(150)) as ImportRow[], "test.csv", async (messages) => {
      held = messages;
    });
    expect(held).toHaveLength(3);
    const before = await orderCount(orgId);
    await deliver([held[0]]);
    expect(await orderCount(orgId)).toBe(before + 50);

    // Stripe says the subscription ended, while batches 2 and 3 are still queued.
    expect((await webhook(cancelledSubscription(subscription, { created: Math.floor(Date.now() / 1000) + 5 }))).body).toEqual({ outcome: "applied" });
    expect(await backgroundJobsAllowed(orgId)).toBe(false);

    const result = await deliver([held[1], held[2]]);
    expect(result.explicitAcks).toHaveLength(2); // refused for good: no retries
    expect(result.retryMessages).toHaveLength(0);
    expect(await orderCount(orgId)).toBe(before + 50); // nothing more was written
    const status = (await importStatus(tenant, started.import_id))!;
    expect(status).toMatchObject({ status: "refused", finished: true, rows_imported: 50 });
    expect(status.stop_reason).toMatch(/plan no longer includes background jobs/);
  });
});

// ---------------------------------------------------------------------------
describe("7. tenant isolation", () => {
  it("one company's usage is never counted against another's, and each company reads its own plan", async () => {
    await setPlan(aOrg, "pro");
    await setPlan(bOrg, "free");
    const usedB = (await usageOf(bOrg).read()).used;
    for (let i = 0; i < 3; i++) await callTool(a.token, "describe_schema", {});
    expect((await usageOf(bOrg).read()).used).toBe(usedB); // B's meter did not move
    expect(content(await callTool(a.token, "get_my_plan", {})).plan.code).toBe("pro");
    expect(content(await callTool(b.token, "get_my_plan", {})).plan.code).toBe("free");
  });

  it("each company has its own meter object, named from the company alone", async () => {
    expect(tenantObjectName({ orgId: aOrg, userId: "" }, "company")).toBe(`org:${aOrg}:company`);
    expect(tenantObjectName({ orgId: aOrg, userId: "" }, "company")).not.toBe(tenantObjectName({ orgId: bOrg, userId: "" }, "company"));
  });

  it("company B can't see company A's billing records, even as the connector with B's company set", async () => {
    const rows = await asConnector(async (db) => {
      await db.query("BEGIN");
      try {
        await db.query("SELECT set_config('app.tenant_id', $1, true)", [bOrg]);
        return (await db.query("SELECT org_id FROM company_billing UNION ALL SELECT org_id FROM billing_checkout_sessions UNION ALL SELECT org_id FROM stripe_events")).rows;
      } finally {
        await db.query("ROLLBACK");
      }
    });
    expect(rows.every((r) => r.org_id === bOrg)).toBe(true);
  });
});
