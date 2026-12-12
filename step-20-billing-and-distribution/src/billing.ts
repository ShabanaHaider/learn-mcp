// Step 20: PLANS, USAGE LIMITS and STRIPE, in one place you can read from top to bottom.
//
// Accounting picture: Stockroom (our client) sells this server to many companies. Each company has a
// SUBSCRIPTION CARD (its plan) and a METER on the wall (units used this month). Before every tool runs, the
// server looks at the card and the meter. Payment itself happens at Stripe's cashier window, outside the chat,
// and Stripe's posted notice (the webhook) is the only thing that changes a company's card.
//
// Where each rule lives (book lessons 17.9 and 20.15, "where does the check of who has paid go?"):
//   - the check runs on the SERVER, for every tool call, in guardTool() in src/index.ts (it calls checkBilling()
//     and chargeBilling() below). Not in a widget, not in a tool description, not in the model.
//   - the count lives in a Durable Object named from the company (CompanyUsage, src/user-state.ts), so it is exact.
//   - the plan lives in Neon (tables plans and company_billing), changed only by the verified webhook below.
//   - payment lives at Stripe (src/stripe.ts). No card detail ever reaches this server.
import { env } from "cloudflare:workers";
import { forBillingLookup, forTenant, query, SHARED_DATABASE } from "./db";
import { createCheckoutSession, verifyStripeSignature, webhookSecret } from "./stripe";
import { companyUsage, type PlanInfo } from "./user-state";
import type { ConfirmationRule } from "./security";
import type { TenantContext } from "./tenant";

// ---------------------------------------------------------------------------
// What each tool costs, in usage units
// ---------------------------------------------------------------------------
// Limits are set from COST (BILLING.md): an ordinary call is one database round trip, so it costs 1 unit. A year-end
// report reads every order of the year and a bulk import writes hundreds of rows, so they cost 25.
export const HEAVY_COST = 25;
export const TOOL_COST: Record<string, number> = {
  generate_sales_report: HEAVY_COST,
  start_sales_report: HEAVY_COST,
  bulk_import_orders: HEAVY_COST,
};
// Tools that are never counted and never blocked, so a company over its limit can always see why and fix it.
export const FREE_TOOLS = new Set(["get_my_plan", "upgrade_plan", "list_my_companies"]);
// Tools that start background jobs. They need a plan with background_jobs (and the job re-checks it as it runs).
export const BACKGROUND_TOOLS = new Set(["generate_sales_report", "start_sales_report", "bulk_import_orders"]);
// Before a call that would use this share of the whole month, the user is asked first (a form that says how much).
export const COST_CONFIRM_SHARE = 0.01;

export const upgradesEnabled = (): boolean => String(env.UPGRADES) !== "off";

// ---------------------------------------------------------------------------
// Reading the plan
// ---------------------------------------------------------------------------
type PlanRow = { code: string; name: string; monthly_units: number; background_jobs: boolean; price_usd_cents: number };
const toPlan = (r: PlanRow): PlanInfo => ({
  code: r.code,
  name: r.name,
  monthlyUnits: r.monthly_units,
  backgroundJobs: r.background_jobs,
  priceUsdCents: r.price_usd_cents,
});

// The company's plan, straight from Neon: its own company_billing row, or the default plan when it has none.
// Billing always lives in the SHARED database, whichever tier the company's sales data is on.
export async function readPlan(orgId: string): Promise<PlanInfo> {
  const fallback = String(env.DEFAULT_PLAN || "free");
  const rows = await forTenant({ orgId, database: SHARED_DATABASE }, (db) =>
    query(
      db,
      `SELECT code, name, monthly_units, background_jobs, price_usd_cents FROM plans
       WHERE code = coalesce((SELECT plan_code FROM company_billing WHERE org_id = $1), $2)`,
      [orgId, fallback],
    ),
  );
  if (rows.length === 0) throw new Error("The plan list has no plan named like the default plan");
  return toPlan(rows[0] as unknown as PlanRow);
}

// The plan, from the company's meter object when it was read in the last 60 seconds, else from Neon.
export async function currentPlan(orgId: string): Promise<PlanInfo> {
  const usage = companyUsage({ orgId });
  const cached = await usage.cachedPlan();
  if (cached) return cached;
  const plan = await readPlan(orgId);
  await usage.cachePlan(plan);
  return plan;
}

// For background work (a queued import, a running report): is the plan paid up RIGHT NOW? This always asks Neon and
// never the 60-second copy, because a cancellation must stop work at its very next check (AGENTS.md, "Authority at run time").
export async function backgroundJobsAllowed(orgId: string): Promise<boolean> {
  return (await readPlan(orgId)).backgroundJobs;
}

export const PLAN_LOST =
  "The company's plan no longer includes background jobs (it was cancelled or changed), so the rest of this work was not done.";

// ---------------------------------------------------------------------------
// The check every tool call passes (called by guardTool in src/index.ts)
// ---------------------------------------------------------------------------
const nextMonthStart = (): string => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
};

function upgradeAdvice(tenant: Pick<TenantContext, "role">, plan: PlanInfo): string {
  if (!upgradesEnabled()) return " Tell the user the plan's allowance is used up.";
  if (plan.code === "team") return " This is the largest plan: tell the user to contact Stockroom.";
  return tenant.role === "admin"
    ? " Tell the user they can upgrade: call upgrade_plan, which returns a Stripe Checkout link that opens OUTSIDE the chat."
    : " Tell the user to ask a company admin to upgrade the plan (only admins can).";
}

export type BillingDecision =
  | { kind: "free" }
  | { kind: "refused"; detail: "plan_limit" | "plan_no_background_jobs"; text: string }
  | { kind: "go"; plan: PlanInfo; cost: number; costConfirm: ConfirmationRule | null };

export async function checkBilling(tenant: TenantContext, tool: string): Promise<BillingDecision> {
  if (FREE_TOOLS.has(tool)) return { kind: "free" };
  const plan = await currentPlan(tenant.orgId);
  const cost = TOOL_COST[tool] ?? 1;

  if (BACKGROUND_TOOLS.has(tool) && !plan.backgroundJobs) {
    return {
      kind: "refused",
      detail: "plan_no_background_jobs",
      text:
        `Plan limit: the ${plan.name} plan doesn't include background jobs (bulk order imports and sales reports). Nothing was done.` +
        upgradeAdvice(tenant, plan),
    };
  }
  const { used } = await companyUsage(tenant).read();
  if (used + cost > plan.monthlyUnits) {
    return {
      kind: "refused",
      detail: "plan_limit",
      text:
        `Plan limit reached: the ${plan.name} plan allows ${plan.monthlyUnits} usage units a month and your company has used ${used}; ` +
        `this call needs ${cost}. Nothing was done. The count starts again on ${nextMonthStart()} (UTC).` +
        upgradeAdvice(tenant, plan) +
        " Don't retry in a loop. get_my_plan shows the usage.",
    };
  }
  // A call that uses a big share of the month asks first, and says how big (an elicitation form, with the usual fallback).
  const costConfirm: ConfirmationRule | null =
    cost > 1 && cost / plan.monthlyUnits >= COST_CONFIRM_SHARE // an ordinary 1-unit call never asks, even on the small Free plan
      ? {
          wordLabel: "the word",
          word: () => "proceed",
          summary: () =>
            `This will use ${cost} of your company's ${plan.monthlyUnits} usage units for the month (${Math.round((cost / plan.monthlyUnits) * 100)}%). ` +
            `Your company has used ${used} so far this month on the ${plan.name} plan.`,
        }
      : null;
  return { kind: "go", plan, cost, costConfirm };
}

// Counts the units, atomically, in the company's meter. Refuses if another call used the last of them in the meantime.
export async function chargeBilling(
  tenant: TenantContext,
  decision: Extract<BillingDecision, { kind: "go" }>,
): Promise<{ ok: true } | { ok: false; text: string }> {
  const taken = await companyUsage(tenant).take(decision.cost, decision.plan.monthlyUnits);
  if (taken.allowed) return { ok: true };
  return {
    ok: false,
    text:
      `Plan limit reached: the ${decision.plan.name} plan allows ${decision.plan.monthlyUnits} usage units a month and your company has used ${taken.used}. ` +
      `Nothing was done. The count starts again on ${nextMonthStart()} (UTC).` +
      upgradeAdvice(tenant, decision.plan) +
      " Don't retry in a loop.",
  };
}

// ---------------------------------------------------------------------------
// get_my_plan
// ---------------------------------------------------------------------------
export interface PlanReport {
  plan: { code: string; name: string; monthly_units: number; background_jobs: boolean; price_usd_per_month: number };
  usage: { month: string; used: number; remaining: number; percent_used: number };
  resets_on: string;
  can_upgrade: boolean; // an admin of a company on a plan below the top one, with upgrades switched on
  upgrade_to: string[];
}

export async function planReport(tenant: TenantContext): Promise<PlanReport> {
  const plan = await currentPlan(tenant.orgId);
  const usage = await companyUsage(tenant).read();
  const paidAbove = plan.code === "free" ? ["pro", "team"] : plan.code === "pro" ? ["team"] : [];
  const canUpgrade = upgradesEnabled() && tenant.role === "admin" && plan.code !== "team";
  return {
    plan: {
      code: plan.code,
      name: plan.name,
      monthly_units: plan.monthlyUnits,
      background_jobs: plan.backgroundJobs,
      price_usd_per_month: plan.priceUsdCents / 100,
    },
    usage: {
      month: usage.month,
      used: usage.used,
      remaining: Math.max(0, plan.monthlyUnits - usage.used),
      percent_used: Math.min(100, Math.round((usage.used / plan.monthlyUnits) * 100)),
    },
    resets_on: nextMonthStart(),
    can_upgrade: canUpgrade,
    upgrade_to: canUpgrade ? paidAbove : [],
  };
}

// ---------------------------------------------------------------------------
// upgrade_plan: make a Checkout page for the signed-in company (admins only; the tool checks the role too)
// ---------------------------------------------------------------------------
export class BillingError extends Error {}

export async function startUpgrade(tenant: TenantContext, planCode: "pro" | "team"): Promise<{ url: string; sessionId: string }> {
  const current = await readPlan(tenant.orgId);
  if (current.code === planCode) throw new BillingError(`The company is already on the ${current.name} plan.`);
  const rows = await forTenant({ orgId: tenant.orgId, database: SHARED_DATABASE }, (db) =>
    query(db, "SELECT stripe_price_id FROM plans WHERE code = $1", [planCode]),
  );
  const priceId = rows[0]?.stripe_price_id;
  if (typeof priceId !== "string" || priceId === "") {
    throw new BillingError("This plan has no Stripe price yet. The server's owner must run npm run stripe:setup first.");
  }
  const session = await createCheckoutSession({ priceId, reference: tenant.orgId });
  // The slip: THIS session was made for THIS company and plan. The webhook reads it back, and believes nothing else.
  await forTenant(
    { orgId: tenant.orgId, database: SHARED_DATABASE },
    (db) =>
      db.query("INSERT INTO billing_checkout_sessions (session_id, org_id, plan_code, created_by) VALUES ($1, $2, $3, $4)", [
        session.id,
        tenant.orgId,
        planCode,
        tenant.userId,
      ]),
    { write: true },
  );
  return { url: session.url, sessionId: session.id };
}

// ---------------------------------------------------------------------------
// Stripe's webhook: POST /stripe/webhook
// ---------------------------------------------------------------------------
// Order of the checks, and why:
//   1. the signature (nothing in an unsigned request is believed)
//   2. which company: found from OUR OWN stored record of the session or subscription, through the narrow lookup in
//      src/db.ts. Never from metadata, client_reference_id or anything else the request says.
//   3. in ONE transaction for that company: remember the event ID (a second delivery stops here), ignore an event
//      older than the change already applied, then change the plan.
//   4. forget the 60-second copy of the plan, so the next call sees the new one.
type StripeEvent = {
  id: string;
  type: string;
  created: number;
  data: { object: Record<string, unknown> };
};

function parseEvent(raw: string): StripeEvent | null {
  try {
    const e = JSON.parse(raw) as Partial<StripeEvent>;
    if (typeof e.id !== "string" || !/^evt_[A-Za-z0-9_]+$/.test(e.id)) return null;
    if (typeof e.type !== "string" || typeof e.created !== "number" || !Number.isFinite(e.created)) return null;
    const object = e.data?.object;
    if (!object || typeof object !== "object") return null;
    return { id: e.id, type: e.type, created: Math.floor(e.created), data: { object: object as Record<string, unknown> } };
  } catch {
    return null;
  }
}

const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export type WebhookOutcome = "applied" | "duplicate" | "stale" | "unknown_company" | "ignored";

export async function handleStripeWebhook(request: Request): Promise<Response> {
  const raw = await request.text();
  if (!(await verifyStripeSignature(raw, request.headers.get("stripe-signature"), webhookSecret()))) {
    return reply(400, { error: "invalid signature" });
  }
  const event = parseEvent(raw);
  if (!event) return reply(400, { error: "not a Stripe event" });

  const object = event.data.object;
  let target: { orgId: string; plan: string; sessionId: string | null; customer: string | null; subscription: string | null } | null = null;

  if (event.type === "checkout.session.completed") {
    const sessionId = text(object.id);
    const paid = object.payment_status === "paid" || object.payment_status === "no_payment_required";
    if (!sessionId || !paid || object.mode !== "subscription") return reply(200, { outcome: "ignored" satisfies WebhookOutcome });
    const found = await forBillingLookup("session", sessionId);
    if (!found || !found.planCode) {
      console.warn(JSON.stringify({ event: "stripe_unknown_session", eventId: event.id }));
      return reply(200, { outcome: "unknown_company" satisfies WebhookOutcome });
    }
    target = { orgId: found.orgId, plan: found.planCode, sessionId, customer: text(object.customer), subscription: text(object.subscription) };
  } else if (
    event.type === "customer.subscription.deleted" ||
    (event.type === "customer.subscription.updated" && ["canceled", "unpaid", "incomplete_expired"].includes(String(object.status)))
  ) {
    const subscriptionId = text(object.id);
    if (!subscriptionId) return reply(200, { outcome: "ignored" satisfies WebhookOutcome });
    const found = await forBillingLookup("subscription", subscriptionId);
    if (!found) return reply(200, { outcome: "unknown_company" satisfies WebhookOutcome });
    // A cancelled subscription returns the company to the free plan; its data and its meter stay as they are.
    target = { orgId: found.orgId, plan: "free", sessionId: null, customer: null, subscription: null };
  } else {
    return reply(200, { outcome: "ignored" satisfies WebhookOutcome }); // an event we don't act on: say "got it" so Stripe stops retrying
  }

  const t = target;
  const outcome = await forTenant(
    { orgId: t.orgId, database: SHARED_DATABASE },
    async (db): Promise<WebhookOutcome> => {
      // Exactly once: the event ID is the primary key, written in the same transaction as the plan change.
      const first = await db.query(
        "INSERT INTO stripe_events (event_id, org_id, event_type) VALUES ($1, $2, $3) ON CONFLICT (event_id) DO NOTHING RETURNING event_id",
        [event.id, t.orgId, event.type.slice(0, 80)],
      );
      if (first.rowCount === 0) return "duplicate";
      // In order: an event older than the change already applied arrived late and must not undo it.
      const [row] = await query(db, "SELECT last_event_created FROM company_billing WHERE org_id = $1 FOR UPDATE", [t.orgId]);
      if (row && Number(row.last_event_created) > event.created) return "stale";
      await db.query(
        `INSERT INTO company_billing (org_id, plan_code, stripe_customer_id, stripe_subscription_id, last_event_created)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id) DO UPDATE SET
           plan_code = excluded.plan_code,
           stripe_customer_id = coalesce(excluded.stripe_customer_id, company_billing.stripe_customer_id),
           stripe_subscription_id = CASE WHEN excluded.plan_code = 'free' THEN company_billing.stripe_subscription_id
                                         ELSE coalesce(excluded.stripe_subscription_id, company_billing.stripe_subscription_id) END,
           last_event_created = excluded.last_event_created,
           updated_at = now()`,
        [t.orgId, t.plan, t.customer, t.subscription, event.created],
      );
      if (t.sessionId) await db.query("UPDATE billing_checkout_sessions SET completed_at = now() WHERE session_id = $1", [t.sessionId]);
      return "applied";
    },
    { write: true },
  );

  if (outcome === "applied") await companyUsage({ orgId: t.orgId }).cachePlan(null);
  // The log line names the event and the company, never the payload (it holds customer details).
  console.log(JSON.stringify({ event: "stripe_webhook", eventId: event.id, type: event.type, orgId: t.orgId, outcome }));
  return reply(200, { outcome });
}

// The two pages Stripe sends the person back to. They say nothing about whether payment worked: only the webhook knows.
export function billingReturnPage(kind: "success" | "cancelled"): Response {
  const message =
    kind === "success"
      ? "Thank you. Stripe is confirming your payment. Go back to your chat and ask Claude or ChatGPT to check your plan (get_my_plan). It can take a minute to appear."
      : "No payment was made. You can close this page and go back to your chat.";
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stockroom billing</title>` +
      `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>Stockroom</h1><p>${message}</p></body>`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  );
}
