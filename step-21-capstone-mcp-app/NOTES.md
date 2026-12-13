# Step 21 notes: Stockroom Inventory (capstone)

Live server: https://learn-mcp-step-21.shaidera.workers.dev/mcp

Defence video: https://youtu.be/mnJMrQSTXAs   ·   Demo video (3 minutes): https://youtu.be/wKRfgxOAsz8

## What I built

**Stockroom Inventory**,  is Stockroom's next product: an inventory and purchasing assistant for small distributors and online sellers. It was built from a real client, my own former UK Amazon FBA business, Shaidera Ltd. Instead of a notebook, WhatsApp orders or Amazon's late restock emails, the team simply asks Claude or ChatGPT, and the right screen appears in the chat: a stock table, a reorder form, a purchase-order card or the inventory dashboard.

It does the work of a careful stock controller:

It watches each product against its own reorder point, and it never suggests re-ordering something already on its way from the supplier.
It follows the real life of a purchase: approved → placed with the supplier → paid → received. Stock goes up only when the delivery is received, and only after payment.
Orders above the company's approval limit (£2,000) wait for the owner.
Staff (the prep centre) can place and receive orders, but they never see costs or totals, and only managers can approve or pay.
Every company only ever sees its own data. This is enforced by the database itself (row-level security), not just by the app.

It is a new product, not an extension of the sales server: new tables, new tools, new screens, and its own Worker (learn-mcp-step-21), D1, KV and Hyperdrive. It runs on its own Neon branch (step-21, copied from step-20) with a new inventory database, so none of the step 20 tables were touched.

My design rule: the simplest design that meets the client's real needs. It covers every Core requirement, plus two extras that the client's own problems justified: Skills (the weekly reorder review and each company's own buying rules) and Durable Objects (a private purchase-order draft per person, plus rate limits).

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    C["Claude (claude.ai / Desktop)"]
    G["ChatGPT (custom MCP server)"]
  end
  C & G -->|"Streamable HTTP /mcp + OAuth token"| W["Cloudflare Worker learn-mcp-step-21<br/>createMcpHandler, 29 tools, 4 screens, 2 skills"]
  W -->|"sign-in, companies, roles"| D1[("D1: Better Auth")]
  W -->|"settings cache org:&lt;id&gt;:settings"| KV[("Workers KV")]
  W -->|"draft + rate limits org:&lt;id&gt;:user:&lt;id&gt;"| DO[["Durable Object: UserState"]]
  W -->|"Hyperdrive, role stockroom_app (no BYPASSRLS)"| N[("Neon Postgres<br/>8 tables, row-level security forced")]
```

- **Tenants and roles.** A company is a Better Auth organization. Roles: **manager** (admin) and **staff** (member). The company comes only from the verified token; the role is read from the database on every request.
- **Data (3NF).** `suppliers`, `products` (each with one supplier, a unit cost, a reorder point and quantity), `purchase_orders` and `purchase_order_lines`, `stock_movements` (opening, receipt, sale, adjustment), plus `company_settings`, `company_playbooks` and `audit_log`. **Stock on hand is not stored**: it is the sum of the movements, so it can never drift from its history (like a ledger balance). Every row has `org_id`; row-level security is forced on all 8 tables.
- **Purchase-order life:** submitted → approved (by a manager, or automatically if the total is at or under the company's approval limit) → placed with the supplier (staff or manager) → paid (managers only, because it is money) → received (stock goes up, only once paid), or cancelled before payment. Every other move is refused, with a message that names the next step. The supplier's delivery time counts from the day the order is placed.
- Boundaries: `ARCHITECTURE.md`. Tenancy: `TENANCY.md`. Threats and their tests: `SECURITY.md`. Logs and traces: `OBSERVABILITY.md`. Releases and rollback: `RELEASE.md`, `TEST-PLAN.md`.

## The Core rows

| Core row | How Stockroom Inventory meets it | Proof |
| --- | --- | --- |
| Remote server, good tools | 29 tools (11 read, 7 write, 11 manager-only) with annotations, Zod 4 schemas, recoverable errors that list valid names | `contract.test.ts`, `inventory.test.ts` |
| Sign-in, many companies | Better Auth + D1, organization plugin, manager and staff roles | `auth.test.ts`, `companies.test.ts` |
| Tenant isolation everywhere | shared tables with forced RLS, per-company settings in KV, tenant-named Durable Objects, cross-tenant suite | `tenancy/cross-tenant.test.ts` (25 tests) |
| Business data | the 8 tables above, normalized to 3NF, in Neon | migrations `0001` to `0004` |
| Screens in the chat | stock table, reorder form, purchase-order card, inventory dashboard, chosen from intent | `widgets.test.ts`, evals |
| Safe against attack | threat model, token audience checks, scopes per tool, typed confirmations for 4 dangerous tools, injection test on supplier terms and PO notes | `security.test.ts` (55 tests) |
| Proven and observable | 194 tests in the Workers runtime, 30-prompt eval set, structured logs and traces | below |
| Production | staging and production environments, CI, release checklist with rollback | `RELEASE.md`, `.github/workflows/step-21-ci.yml` |
| A price | below and in `CLIENT.md` | |

KV is used only for the per-company settings cache, as part of the tenant-isolation row; I don't count it as an extra.

## The extras I chose (and why)

### Extra 1: Skills over MCP (`weekly-reorder-review` + `company-playbook`)

- **Need.** Every Monday the manager does the same review: what is low, what is already on order, what to order from whom, and whether it needs approval. Each company also has its own rules ("order pitchers in multiples of 50", "orders over £2,000 need Shaidera's approval", "no more than 60 days of expected sales on hand and on order").
- **Why simpler isn't enough.** A long tool description can't hold a procedure plus each company's own rules, and a prompt (step 3) can't be different per company. A skill carries the procedure once for everyone, and the playbook skill is built per company and served only to that company (`cacheScope: "private"`).
- **Cost.** Nothing extra: skills are served by the same Worker from code and one small Neon row per company.
- **Fallback.** Where a client doesn't support Skills yet, the same playbook is available through the `get_company_playbook` tool, and `suggest_reorders` does the review's arithmetic on its own.

### Extra 2: Durable Objects (purchase-order draft + per-user rate limits)

- **Need.** Buyers build an order over several messages ("200 Danali 10-cup pitchers", later "and 300 Prime 32oz bottles", later "it's for Brita UK"). The draft must survive between messages and chats, and a retried submit must never create two orders. The client also asked for protection against a runaway script.
- **Why simpler isn't enough.** The Worker keeps nothing in memory between requests. KV is eventually consistent, so two quick messages could lose a line, and Neon would need a drafts table, locks and clean-up for something that is not yet a business record. A Durable Object per person (`org:<orgId>:user:<userId>`) is strongly consistent, locks the draft while it is submitted, and clears itself after 7 idle days.
- **Cost.** A few requests and a few KB of storage per active person; within the free allowance at this size.
- **Fallback.** Not an extension: works in every client. Anyone can also skip the draft and use the reorder form.

### Extras I left out (one line each)

- **Reference data and starter prompts:** the catalogue and supplier terms are already reachable through tools, and the skill replaces a "weekly stock check" prompt.
- **Company sign-in (SSO):** none of Stockroom's small-business customers has an identity provider to connect.
- **Enterprise tier:** no customer needs a dedicated database yet; `forTenant()` is the single door, so a router can be added later without touching tools.
- **Search by meaning:** the questions are about numbers (stock, orders), not documents; exact names and SKUs work better.
- **Background work (Queues):** no bulk imports were asked for; a store adds a product with `add_product`.
- **Multi-step job with waiting (Workflows):** approval and receipt are two clicks by people, not a long-running job; the status in Neon is enough.
- **Long-running work (Tasks):** every answer comes back in well under a second.
- **Events:** the client never asked for alerts; the dashboard shows what needs attention when they look.
- **Self-serve billing:** sold to Stockroom's customers by invoice for now (see the price); Stripe can be added from step 20 later.
- **Directory listing:** customers get the connector URL from Stockroom directly.

## Evaluation results

**Automated tests** (`npm test`, real Workers runtime, Postgres): **194 of 194 passed** on 13 Dec 2026 (12 test files, 793 seconds, against the Neon `step-21-dev` branch).

| File | What it proves | Tests |
| --- | --- | --- |
| `tenancy/cross-tenant.test.ts` | B's secret supplier, product and PO-7777 invisible to A; same PO number in both companies; RLS with the WHERE removed; removal and demotion | 25 |
| `security.test.ts` | tokens, scopes, confirmations, injection (supplier terms, PO notes), input, secrets, rate limits, audit log | 55 |
| `inventory.test.ts` | stock math, no negative stock (10 simultaneous sales), PO lifecycle, approval limit, reorder suggestions, costs hidden from staff | 17 |
| `user-state.test.ts` | the draft over several messages, a retried submit makes one order, 25 simultaneous writes → exactly 20 | 15 |
| `widgets.test.ts` | the 4 screens and the calls they make back | 15 |
| `skills.test.ts` | shared skill the same for everyone, playbook only for its company | 16 |
| others | auth, companies, tenant module, contract, telemetry, eval set | 51 |

**Eval set** (`evals/prompts.json`): 30 prompts from an inventory manager and store staff, covering 26 of the 29 tools. Manual pass (`evals/manual-pass.md`; screenshots `claude-eval-B1.png`, `claude-eval-B2.png`, `chatgpt-eval-B1.png`, `chatgpt-eval-B2.png`):

| | First pass | Final |
| --- | --- | --- |
| Claude | 18 / 18 run (12 not run live) | 18 / 18 run |
| ChatGPT | 18 / 18 run (12 not run live) | 18 / 18 run |

**Automated tool-choice run** (`npm run evals`, model claude-sonnet-5-5, 13 Dec 2026, full table in `evals/results/automated.md`): **25 of 30 chose the expected tool first time.** The 5 misses are all "look first, then act" choices, and none picked a wrong *action*: 10 (record a payment) and 15 (approve) first chose `show_purchase_order` to look at the order; 19 (stock correction) first chose `list_products` to find the item; 25 (add a product) first chose `list_suppliers` to check the supplier exists; 27 (change the approval limit) first chose `get_company_playbook` to read the current rules. The test only looks at the model's first call, and in a real chat the next call would be the action. I changed nothing: making these prompts pass would need new tool wording and a redeploy, and I would rather keep the first-pass number honest. A version 1.1 item is to tighten those five tool descriptions and re-run. (Part 2, the connector run against a staging server, was not run: there is no staging server for this step.)

What failed and what I changed: in Claude every prompt I ran gave the right tool and screen first time (13 Dec 2026, as the manager at Shaidera Ltd, prompts reworded for Brita). I did not run the 12 prompts that change real data or need another user (place, pay, approve, receive, cancel, stock changes, submit draft, add supplier and product, change the limit, invite): the automated tests and tool-choice evals cover them. ChatGPT: the same 18 prompts, run as Prep4one (staff) at Shaidera Ltd, all gave the right tool and screen first time, and no price was shown to staff anywhere.

## Setup steps for a new client (a new company on the live server)

1. The manager opens the connector URL in Claude or ChatGPT and signs up; Stockroom creates their company with them as manager.
2. The manager adds suppliers and products by chat ("Add a supplier ...", "Add a product ..."), with opening stock.
3. The manager sets the approval limit and reorder rules ("Set our approval limit to 500").
4. The manager invites staff by email (`invite_member`); staff accept the link and connect.

(For a demo company: `npm run db:seed <manager email>` loads the sample data, run against the live branch after checking the printed host.)

## Known limits and fallbacks

- Receiving is all or nothing; a part delivery is received, then corrected with an adjustment.
- One currency label per company; costs are not converted.
- Skills: where a client doesn't support them, `get_company_playbook` and `suggest_reorders` give the same help.
- Elicitation: where a client has no forms (ChatGPT today), dangerous tools use the two-call typed confirmation.
- 20 changes and 300 reads per person per minute.
- ChatGPT can show a card from before an action (for example "Paid" after the delivery was already recorded by a tool call). Clicking its button then gets a clear refusal ("already received, nothing was changed"), so data stays correct; asking to show the order again gives the current card.
- Costs are hidden from staff in every tool and screen, but a determined staff member could still get rough clues: whether an order was approved automatically (it depends on the real total), the approval limit itself, and any price a manager types into a note or supplier terms. Documented in `SECURITY.md` as R16; the proper fix is a "receive only" role (version 2).
- Dates and times are stored and shown in UTC (UK time in winter). A user in another time zone, for example Pakistan, can see yesterday's date late at night. A time-zone setting per company is a version 2 item.
- The playbook's buying rules (for example "stock on hand plus stock on order plus the new order must not exceed 60 days of expected sales") are guidance the model applies, not a server check: there is no sales-rate or days-of-cover tool yet, so the model asks the user for expected sales. Only the approval limit is enforced by the server. A days-of-cover figure per product, calculated from recent sales movements, is the first item for version 2.

## Version 2 plan

What I would build next if the client kept paying (the same list is in CLIENT.md, "Out of scope"):

1. **Days of cover per product**, from recent sales, so the 60-day buying rule becomes a check the server enforces.
   The same sales figure will also set each reorder point automatically: **reorder point = daily sales × days until new stock can sell** (for Brita, 10 + 6 = 16 days). In version 1 the reorder points are starting values (pitchers 60, bottles 80, filters 100) that a manager can change by chat.
2. **Sales orders for Universal Ware's Amazon sales**: sales order received, payment received, delivery made, the mirror of the purchase-order steps. Version 1 records each sale simply as stock going out (`record_stock_movement`, kind sale).
3. **Seller Central import**, so sales and stock levels arrive from Amazon instead of being typed in.
4. **Profit per product**: selling price minus cost, Amazon fees, prep-centre and storage costs (needs the import).
5. **Stock in more than one place**: Brita's warehouse, Prep4one and Amazon tracked separately.
6. **Aged-stock alert** before units reach 90 days in Amazon's warehouse, with storage-fee estimates.
7. **A "receiver only" role** for an outside prep centre, narrower than staff.

## Demo script (3 minutes)

1. **(0:00) The problem.** "I ran an Amazon FBA business. Stock-outs and double ordering cost money. This app runs stock and ordering by asking Claude."
2. **(0:20) Dashboard.** In Claude: "How is our stock looking overall?" Show 1 out of stock and 5 low.
3. **(0:45) Reorder.** "What should I reorder this week?" Show that Prime 32oz is not suggested, because it is already on order. Then open the reorder form (the suggested 200).
4. **(1:20) Order steps.** Show PO-1002: approved, placed, paid, received.
5. **(1:50) Staff.** In ChatGPT as Prep4one: the same order with no prices, and the delivery recorded.
6. **(2:25) Isolation.** Reconnect into Prep4one's own company: no products and no PO-1002.
7. **(2:45) Close.** "£150 setup and £39 a month. Version 2 adds Universal Ware sales orders."

## Price

**£150 one-time setup** (products, supplier, reorder points, training) plus **£39 per company per month**, including support and small changes. The same price is in `CLIENT.md`.

Running costs behind it (check current prices on cloudflare.com and neon.com before quoting):
- Cloudflare Workers Paid: USD 5 a month for the whole server, which covers many small companies (Workers, KV, D1, Durable Objects and Hyperdrive usage at this size stay inside the included amounts).
- Neon: the free plan for a pilot; a paid Neon plan is usage-based, roughly USD 15 to 25 a month for one shared database serving the first 20 to 50 companies.
- So with 20 companies: about USD 30 (roughly £25) a month in running costs against £780 a month in fees. The price pays for the work (setup, support, changes), not the servers.

## Required reading: Sell the work, not the software

I read the four pages and concluded that, as a forward deployed engineer, I should sell the work, not the software. My first service is a stock-and-reorder setup for small UK Amazon FBA sellers, a business I know first-hand because I ran one myself. Shaidera Ltd is my first client and my reference case. Its stock flows like this: Brita UK (supplier) → Prep4one (its own prep centre, the middleman, which prepares the stock) → Amazon's warehouse → customers, through Shaidera Ltd's Amazon shop, Universal Ware. For each new seller I load their products and supplier terms, set their reorder points and approval limits, give their own prep centre a staff login that hides costs, and train them, for a one-time fee of £150 per company.

After that, the seller pays me £39 a month per company for the result: no stock-outs on their best-selling products, no double ordering, and no paying for stock they cannot sell within 60 days. My target customers are sellers with roughly 20 to 100 products and a prep centre, because I know their problems, such as stock-outs in peak season and aged stock sitting in Amazon's warehouse. My price pays for my setup work and support, not for the server, which costs me only about £1 to £2 a month per company..

## Practice questions

Practice: 1B, 2B, 3A, 4B, 5A, 6B, 7C, 8D, 9D, 10D. Score 7/10

## Build log: what I learned at each stage

Short notes written as I went. I will reword them in my own voice before I submit.

| When (PKT) | Stage | What I did | What I learned |
| --- | --- | --- | --- |
| 13 Dec, 12:30 AM | Client brief | Wrote CLIENT.md from my own UK Amazon FBA business (Brita pitchers, Prime bottles, filters) | A real client problem (over-ordering for a discount, then storage fees and 90-day aged stock) gives the app a clear purpose. The tools follow from the pain, not the other way round. |
| 13 Dec, 1:00 AM | Neon branch | Created branch `step-21` from `step-20`, added a new `inventory` database, then `step-21-dev` from `step-21` | A branch is a copy of the parent at that moment, so I had to create the database first, before the child branch. A separate database keeps the new tables apart from the step 20 ones in the same branch. |
| 13 Dec, 1:15 AM | Connection strings | Copied the owner strings for both branches with pooling off, and kept them in Notepad, not in chat | Hyperdrive does its own pooling, so it needs the direct host (no `-pooler`). A connection string holds a password, so it goes only in `.dev.vars`, which Git ignores. |
| 13 Dec, 1:25 AM | Dev database | `npm run db:migrate`, then `npm run db:app-role dev` | Always check the printed host before a database command. The app connects as `stockroom_app`, a role that cannot bypass row-level security, never as the owner. |
| 13 Dec, 1:30 AM | Tests | `npm test` against the dev branch: 191 of 191 passed in 14 minutes | Tests against the real cloud database are much slower than a local one (Singapore is far away), but they prove the row-level security and roles work on Neon itself, not just on a copy. |
| 13 Dec, 1:45 AM | New requirement | Asked for staff not to see supplier costs, as in my real business (staff only ever saw the delivery note) | A role is about what a person may SEE, not only what they may DO. Hiding costs is least privilege applied to data. |
| 13 Dec, 2:00 AM | Built it | One check (`seesCosts`) used by every tool that returns money; the screens hide the cost columns for staff; 3 new tests; 194 of 194 pass | Putting the rule in ONE place means a new tool can't forget it. Hiding a number from a person must not change the business rule: the approval limit still uses the real total on the server. |
| 13 Dec, 2:15 AM | Live setup | Migrated the live branch, set the app role, created D1, KV and Hyperdrive (caching off), two secrets, deployed `learn-mcp-step-21` | The order matters: the Worker needs its database, cache, Hyperdrive and secrets before it can start. Each step printed what it touched, so I checked the host every time. |
| 13 Dec, 3:00 AM | First company | Signed up in Claude, renamed the company to Shaidera Ltd, loaded my real product list (26 Brita lines in GBP) | The company comes from my sign-in, not from anything I type in chat. Sample data from my own business makes the demo honest. |
| 13 Dec, 3:45 AM | Order steps | Asked for "placed" and "paid" steps between approval and delivery, because in my business I sent the order, paid Brita, and only then did the goods come | Approval, placing, paying and receiving are four different events with different people. The app records who did each and when, and refuses a delivery before payment. A small database migration added the steps without touching old orders. |
| 13 Dec, 5:15 AM | Staff test in ChatGPT | Signed in as Prep4one (staff) in ChatGPT, chose Shaidera Ltd, opened PO-1002 and recorded the delivery | Staff see quantities but no prices. The company comes from the sign-in, not from anything typed. When I clicked "Delivery received" on an old card, the server refused a second receive and changed nothing, so stock can never be counted twice. |
| 13 Dec, 5:45 AM | Live isolation test | Reconnected ChatGPT as the same Prep4one login but chose "Prep4one's company" at sign-in, then asked for products and PO-1002 | 0 products and "PO-1002 not found", although the same person had just received PO-1002 in Shaidera Ltd. The company is fixed per connection by the sign-in, so to change company you reconnect; ChatGPT keeps using the Primary connected account, which first looked like a leak but was not. |

## Changelog

- 13 Dec 2026, 1.0.0, first release of Stockroom Inventory, approved by Shaidera (Shaidera Ltd).

## Reflection

- What I learned: I learned to work as an FDE: finding out what a client really needs and building it for them. My client is Shaidera Ltd, my own business, where I am both the FDE and the owner. Prep4one is a prep centre that works as staff of Shaidera Ltd and also has its own business with its own company in the app. Each company only ever sees its own data, and one person can belong to several companies but works in only one at a time, chosen when they connect. The app has two kinds of rules. The hard rule is enforced by the server: an order above the approval limit (£2,000) needs the manager's approval. The soft rule is guidance that Claude applies: don't buy more than 60 days of stock, counting what is already on hand and on order. The supplier is Brita UK, who sells to Shaidera Ltd. Universal Ware is my Amazon store, and recording its sales orders is planned for version 2. The price for a client is a one-time setup fee (£150) and then a small monthly fee (£39).

- What was hard and how I got past it: The hardest part was not the code but getting the business rules right. At first, the app let the prep centre see what I pay Brita. In my real business, the prep centre only gets the delivery note and never the invoice, so I asked for costs to be hidden from staff, and then I tested it in ChatGPT as Prep4one. I also noticed that "mark delivery received" straight after approval did not match how buying really works. An order is approved, then placed with the supplier, then paid, and only then does the delivery arrive, so I asked for the placed and paid steps to be added. The second hard part was the sign-in: one person can belong to several companies, and Claude and ChatGPT keep using the account they were first connected with, so I had to disconnect and reconnect to switch company. I got past it by testing one thing at a time, checking "which company am I in?" before each test, and keeping notes of what each test showed.

- What I will learn next on my own: I will build version 2 of Stockroom Inventory: days of cover, sales orders for Universal Ware, and profit per product. The plan is already in this file.
