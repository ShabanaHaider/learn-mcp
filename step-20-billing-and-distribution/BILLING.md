# Billing: how plans, limits and Stripe work in this server

## The plans (table `plans` in Neon)

| Plan | Price | Units a month | Background jobs (imports, reports) |
| --- | --- | --- | --- |
| Free | $0 | 100 | No |
| Pro | $29 a month | 2,000 | Yes |
| Team | $99 a month | 20,000 | Yes |

**Units.** An ordinary tool call costs 1 unit. A sales report or a bulk import costs 25. Using `get_my_plan`, `upgrade_plan` or `list_my_companies` costs nothing, so a company over its limit can always see why and fix it.

**Why these limits (cost first).** One unit is roughly one database round trip plus a little Worker time. On free plans the real costs are near zero, but at paid scale the limits are what keep a $29 plan from costing more than it earns: 2,000 units is about 2,000 queries a month, far below what Neon and Cloudflare charge for. Reports and imports read or write hundreds of rows, hence 25. These numbers are my starting proposal: change them in the `plans` table (a new migration) once you know your real costs.

## Who decides, and where

| Question | Answered by | Where |
| --- | --- | --- |
| May this call run? | the server, on every call | `guardTool()` in `src/index.ts`, `checkBilling()` in `src/billing.ts` |
| How many units are used this month? | a Durable Object per company, `org:<orgId>:company` | `CompanyUsage` in `src/user-state.ts` |
| Which plan is the company on? | Neon (`company_billing`), copied for 60 seconds into the object | `readPlan()` / `currentPlan()` |
| Did the company pay? | Stripe, told to us by a signed webhook | `handleStripeWebhook()` |
| Who may start a payment? | admins only | `upgrade_plan` (and a second check in the tool) |

Nothing in a widget, a tool description or the model decides anything about payment.

## The payment flow

1. Admin: "upgrade us to Pro". The model calls `upgrade_plan`.
2. The server creates a Stripe Checkout session and **records it against the signed-in company** (`billing_checkout_sessions`).
3. Claude gets a URL-mode elicitation (ChatGPT gets the link in the answer). The person pays on Stripe's page. No card detail touches the chat or this server.
4. Stripe posts `checkout.session.completed` to `/stripe/webhook`. The server checks the signature, then finds the company **from its own stored record of that session** (never from metadata), and in one transaction records the event ID, ignores it if older than the last change, and sets the plan.
5. The usage object forgets its 60-second copy of the plan, so the next call sees the new plan. `get_my_plan` confirms it.

A cancellation (`customer.subscription.deleted`) returns the company to Free. Queued imports and running reports re-check the plan in Neon before each batch, each page and before publishing, and stop with a clear reason.

## Narrow lookup: why the webhook can find a company without a signed-in user

Row-level security hides every row unless a company is set. A webhook has no company. Instead of a `SECURITY DEFINER` function (the role check forbids those), migration 0016 adds one extra policy branch: a billing row is also visible when its Stripe session or subscription ID equals a setting that only `forBillingLookup()` in `src/db.ts` sets. You must already know the exact ID; nothing can be listed.

## What is not covered (honest list)

- Upgrades between paid plans through Stripe's customer portal, failed-payment retries (`past_due` keeps the plan), refunds and proration. Only a new purchase and a cancellation change the plan.
- Prices are set in US dollars; the sales data is in PKR. They are separate things.
- The tests use a fake Stripe session; the real Stripe page is exercised only in your manual test-mode purchase.
