# Step 20 notes

Live server: https://learn-mcp-step-20.shaidera.workers.dev/mcp

## What I built

Plans and payment for Stockroom: three plans (Free, Pro, Team) stored in Neon, a monthly usage meter per company (a Durable Object), a plan check on every tool call, Stripe Checkout in test mode with a signed webhook that is the only thing that changes a plan, `get_my_plan` with a small widget, `upgrade_plan` (admins only, URL-mode elicitation with a plain-link fallback), a cost confirmation before heavy actions, and the directory preparation in `DISTRIBUTION.md`. How it works: `BILLING.md`.

## Setup decisions

- Copied Step 19 into this folder and renamed everything to `learn-mcp-step-20` (own D1 database, KV namespace, four queues, Hyperdrive configs and Workflow).
- Neon: a new project `stockroom-steps-20-on` with branches `step-20` (live) and `step-20-dev` (tests), because the earlier project was at the free plan's 10-branch limit.
- **A third Cloudflare account.** My first account (`shabana-haider`) holds steps 1 to 12 and my second (`shaidera-us`) holds steps 13 to 19. Both reached the free plan's 10 Hyperdrive configs, and every earlier step is still live for grading, so I made a third free account (`shaidera.workers.dev`) for steps 20 and 21, as `docs/costs-and-cleanup.md` allows. Nothing was deleted.
- Stripe test mode only (a Stripe sandbox); keys are in `.dev.vars` and Wrangler secrets, never in Git.
- `scripts/check-security.mjs` now lets `src/stripe.ts` (only) send the server's own Stripe key in an Authorization header.
- **Widgets are stored compressed.** With the new plan widget, the eight widget pages came to 5.2 MB of text and the test runner crashed ("Message is too large", WebSocket error 1009) as soon as two test files ran one after the other. I changed `scripts/build-widgets.mjs` to store each page as gzip plus base64 (about 1.9 MB), and `src/widgets.ts` unpacks a page only when a chat app asks for it. After that the full `npm test` passed.

## Results

`npm test` passed 370 of 370 tests in 27 files on 2026-12-12 (about 37 minutes, because every query goes to Neon). Typecheck, the architecture check and the security check pass.

All screenshots are saved in this step's folder. Claude is the company "Aamir Hassan's company" (admin); ChatGPT is a second company.

| App | What I did | What happened | Screenshot file |
| --- | --- | --- | --- |
| Claude | `get_my_plan` on the Free plan (limit set to 10 units for the test) | The plan card showed Free, 4 of 10 units used, 6 left, background jobs not included. | `claude-plan.png` |
| Claude | hit the Free limit | "your company has used all 10 units on the Free plan. Nothing was run", with the options to wait for the reset or upgrade. The 2025 sales report was refused too: the Free plan has no background jobs. | `claude.png` (also `claude-plan2.png` for the limit message on a second question) |
| Claude | upgraded with the Stripe test card | Stripe's page confirmed the payment and Stockroom showed its own "Thank you, Stripe is confirming your payment" page. | `claude-plan3.png` |
| Claude | `get_my_plan` after the upgrade | The plan card showed Pro, $29/mo, 10 of 2,000 units used, background jobs included, and Claude said the blocked actions should work now. | `claude-plan4.png` (also `claude-plan5.png` and `claude-usage.png`, which also show the 2025 report that then ran) |
| Claude | the cost question before a heavy action | A form from Stockroom asked: "This will use 25 of your company's 2000 usage units for the month (1%). Your company has used 37 so far this month on the Pro plan. To go ahead, type the word: proceed". I did not confirm it. | `claude-usage1.png` |
| Claude | `generate_sales_report` for 2024 | The report was built for the fiscal year 2024-25 and was empty (no 2024 orders), waiting for an admin to approve it. | `claude-usage2.png` |
| ChatGPT | `get_my_plan` for a second company | The plan card showed Free, 0 of 10 units used. Before the upgrade tool, ChatGPT showed a "Suspicious Instruction" warning about the tool description (see Problems). | `chatgpt.png` |
| ChatGPT | `upgrade_plan` for that company | ChatGPT showed "Upgrade checkout created" and a Stripe "Proceed to payment" button, and said the company is not on Pro until Stripe confirms. I did not pay in ChatGPT, and I did hit the usage limit there. | `chatgpt-plan.png` `chatgpt-usage-limit` |

What I noticed:
- Claude does not call the server for every message, so the usage count is smaller than the number of replies. Only a real tool call uses units.
- In Claude's step 20 chat, "top products" at first said no sales while the report later showed real data (91 orders in the 2025-26 fiscal year). The report treats the year as 1 July to 30 June, so it is worth saying which period I mean.
- The policy search (`search_sales_policy`) said "no policy documents loaded yet" because my `npm run embed` run went to a different database than the live one. I need to run it again in the PowerShell window that holds the live `$env:DATABASE_URL`.
- The plan card is free to look at and has no pay button. The upgrade is a link to Stripe's own page.

## Problems I met and how I fixed them

- **Billing test failures at first.** A call on the Free plan costing 1 unit is 1% of 100, which wrongly triggered the "are you sure?" question; it now asks only for heavy calls. The upgrade link prompt needs a client that supports URL requests, so other clients get a plain link.
- **The whole test run crashed (26 errors) although every file passed alone.** Cause: the widget pages were too big (see above). Found by testing two files at a time and comparing with step 19.
- **ChatGPT's "Suspicious Instruction" warning.** ChatGPT's safety check disliked the sentences in the `upgrade_plan` description that say when to call it. The Stripe link still worked after I allowed it once. I wrote this up in `DISTRIBUTION.md` (section 5) as something to reword before a real listing.
- **Hyperdrive limit (10 per account).** Fixed with the third Cloudflare account (above).
- **Wrong database seeded.** The sample data first went to a different database because `$env:DATABASE_URL` was not set in that PowerShell window. I checked the `Database:` line before re-running.

## Tenant isolation

Each company has its own meter object (`org:<orgId>:company`) and its own plan row. A Checkout session is recorded against the company that asked for it, and the webhook finds the company from that record, never from Stripe metadata (tested). The billing tests also check that company B cannot read company A's billing rows, and that a payment for A cannot change B.

## Practice questions

Practice: _(1 D, 2 B, 3 D, 4 A, 5 B, 6 B, 7 C, 8 A, 9 A, 10 A)_Score 6/10

## Reflection

Write these three in your own words:

- What I learned: What I learned: A plan is not just a price. It is a rule the server checks on every call. The usage is counted per company, and only Stripe's signed notice, never the chat, can change a company's plan. I also learned that a big action should tell the customer its cost and ask first, and that the plan card should only show information, with the payment on Stripe's own page.
 
- What was hard and how I got past it:The hardest part was not the billing code but the setup: the full test run crashed even though each file passed alone, and I ran out of free Hyperdrive slots on Cloudflare. I found the crash by testing two files at a time and comparing with step 19. The widget pages had grown too big, so we stored them compressed. For the Hyperdrive limit, I made a third free Cloudflare account instead of deleting an earlier step's server.

- What I will learn next on my own: How to read a Stripe webhook log to see why a payment did or did not change a plan, how to keep my free-plan limits in view before each deploy, and how to word tool descriptions so ChatGPT's safety check does not flag them
