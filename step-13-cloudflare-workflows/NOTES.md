# Step 13 notes: Durable jobs with Cloudflare Workflows

**Live MCP URL:** https://learn-mcp-step-13.shaidera-us.workers.dev/mcp (deployed and working in Claude and ChatGPT, 6 Dec 2026)

## What this step does

Stockroom's customers want a **year-end sales report**: every order of a fiscal year added up by month, product and customer, and **signed off by a manager before it is published**. Reading a whole year can take minutes, and a sign-off can take days, so it can't happen inside one tool call. It now runs as a **Cloudflare Workflow** (`SalesReportWorkflow` in `src/reports.ts`), inside the same Worker that serves `/mcp`.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `start_sales_report` (any member) | Works out the fiscal year's dates from the company's settings (with a July start, `2025` = 1 Jul 2025 to 30 Jun 2026), records the report in `sales_reports`, starts one Workflow run with the same ID and the tenant envelope, and answers at once with the report ID. If that year's report is already in progress, returns it instead of starting a second one | write, not destructive, not idempotent |
| `get_report_status` | The stage (queued, reading orders, waiting for approval, approved, published, or stopped with a reason), orders read so far, the run's own status, and once ready a summary: revenue, best month, top 3 products and customers. The full figures by month are in the structured result. Without an ID, lists the company's 5 latest reports | read-only |
| `approve_report` (admins only) | Records the approval and sends the `report-approval` event the run is waiting for | write, not destructive, idempotent |

**The steps of one run** (each `step.do` result is saved by Cloudflare):

1. `check the request`: is the person who asked still a member, and does the report belong to them and their company?
2. `read orders, page 1`, `page 2`, ...: 50 orders at a time (keyset paging), each page added up on its own. Only the totals are saved, never the rows.
3. `pause after page N`: a 2-second `step.sleep`, so a big report never hogs the database.
4. `save the report`: the combined figures go into `sales_reports`, stage `awaiting_approval`.
5. `wait for a manager's approval`: `step.waitForEvent`, up to 7 days. The run sleeps and uses no CPU meanwhile.
6. `check the approval and publish`: re-checks both people's rights, then stage `published`.

- **Retries.** Every database step retries 3 times (after 5, 10 and 20 seconds). If a step still fails, the run records `failed` with the step's name and what to do next (start a new report), and shows as Errored in the dashboard.
- **Idempotent steps.** Each step *sets* values (`stage = 'reading', orders_read = 100`) rather than adding to them, and the report is saved under its own key (company, report ID), so a step that runs twice leaves the same row.
- **Only deterministic code outside steps.** On a replay, `run()` starts again from the top and finished steps hand back their saved results, so outside the steps the code only does arithmetic on those results. Even "today's date" is read inside the save step.
- Migration `0012_sales_reports.sql` adds `sales_reports` with forced row-level security, and a partial unique index so only one report per company and year can be in progress.

## Tenant isolation and authority at run time

- The run's params are the tenant envelope `{ orgId, userId, requestId }` from the verified request plus the report ID. The model never supplies a company or user.
- Every step calls `resolveEnvelope()` (still a member?) and reads and writes only through `forTenant(...)`.
- Before publishing, the run re-checks in D1 that the **approver is still an admin** and the **asker is still a member**. If not, the report ends as `refused` with the reason and is not published.
- `get_report_status` and `approve_report` look the report up in the caller's own company first. Another company's report ID gets exactly the same answer as a made-up one, and its run is never touched.
- A run started with a forged envelope (another company, or a person who isn't a member) finds nothing and writes nothing.
- Tests: `tests/tenancy/cross-tenant-reports.test.ts` (5) and `tests/reports.test.ts` section 4 (approver demoted between approving and publishing; asker removed).

## Tests

Expected: **202** (186 from step 12 + 11 in `tests/reports.test.ts` + 5 in `tests/tenancy/cross-tenant-reports.test.ts`). `npm run db:check`: **98 checks**.

`npm test`: 202 passed (17 test files),6 Dec 2026, against the step-13-dev branch. `npm run db:check`: 98 checks passed

## What I saw in Claude and ChatGPT

**Claude, as Hassan (Hassan Wholesale, shared tier).** I asked for the year-end sales report for fiscal year 2025-26 (1 July 2025 to 30 June 2026) but claude has showed me results from get_sales_summary instead of start-sales-report and give me the correct output when i asked and then give me the report id also. Also Chatgpt has shown the report id on demand

- **Surprise 1: the wrong tool.** In my first chat Claude showed the sales *chart* (`get_sales_summary`) instead of starting a report, so I saw no report ID. A tool is its description: we added a line to `get_sales_summary` ("not for a year-end report: use start_sales_report") and to `start_sales_report` ("saves it as a report with a report_id"), redeployed, and asked again in a new chat, naming the tool.
- **Surprise 2: no duplicate.** The second time, Claude said a report for this year was *already in progress* and picked that one up instead of starting another. So my first chat had started one in the background after all, and the "one report in progress per year" rule worked.
- **At "waiting for approval"** it showed: revenue PKR 1,749,900 from 91 orders, 2,503 units, 9 customers and 12 products; best month March 2026 (PKR 316,030); top products Desi Ghee 1kg, Laundry Detergent 1kg, Cooking Oil 5L; top customers Lahore Traders, Hassan Wholesale, Karachi Foods. These match the sales chart for the same dates exactly (PKR 1,749,900, 91 orders), so the page-by-page totals are right.
- **It asked before approving** ("Do you want me to approve it now? That only works if your account is an admin"). I said yes; it approved, and the status then said **PUBLISHED**.

**ChatGPT, as Imran (Indus Retail, dedicated tier).** I asked for the year-end sales report for fiscal year 2025-26 (1 July 2025 to 30 June 2026) but ChatGPT has showed me results from the correct tool but shown the report id on demand.

## The runs in the Cloudflare dashboard

I have created a new account in the Cloudflare by my different email , then Workflows, then learn-mcp-step-13-sales-report, i have  two rows of  two runs (Cloudflare calls them instances) of your year-end report Workflow, one for Hassan Wholessales in Claude and the other for Indus Retail in Chatgpt

Hassan Wholesale's report, started in Claude.
Indus Retail's report, started in ChatGPT as Imran.

_(add: where you found the Workflow, the list of steps in one run, what a waiting run looked like, and its status after approval)_

## Workflow, Queue or Durable Object?

A queue is an intray of many seperate bundles that can be posted in any order whereas the workflow is one job and its stages must go in order. 

A queue is like the posting clerk's in-tray in step 12: many **separate** bundles of vouchers, each posted on its own, in any order, by whichever clerk is free. That suits a bulk import, because batch 3 doesn't depend on batch 2.

The year-end report is **one** job whose stages must happen **in order**: read every page of orders, then add them up, then save the report, then **wait days** for a manager, then check the manager is still a manager, then publish. A queue has no idea of "the same job, step 4 of 6", can't wait for a person's approval, and has no status of the whole job to ask about. A Workflow has all three: named steps whose results are saved (so a crash carries on from the next step), `step.waitForEvent` to wait for the approval without using any CPU, and one run ID whose status the model can check with `get_report_status`.

In short: **many independent pieces of work → a queue; one job with ordered stages and a wait → a Workflow.**

## Setup notes: free-plan limits I hit

- **Neon:** my first Neon project reached the free plan's 10 branches. Nothing is graded until the end, so I didn't delete any `step-NN` branch: I deleted only old `-dev` test branches, and made a **second Neon project** for steps 13 to 20 (`step-13` and `step-13-dev`, built from the migrations, as `docs/costs-and-cleanup.md` suggests).
- **Cloudflare:** my first account reached the free plan's 10 Hyperdrive configs (two per step from step 8). Every one is used by a live step, so steps 13 onward run on a **second free Cloudflare account** (subdomain `shaidera-us.workers.dev`). Steps 1 to 12 stay live on the first account.

## Practice questions

1C,2B,3C,4D,5B,6D,7A,8A,9D,10B and your 6/10

## Reflection

- **What I learned:**I have learned what is workflow which is like the year-end report and it must run in in order. It retries a step if it fails, carries on after a crash, and can wait days for a manager's approval. It is differs from a Queue, which moves many separate jobs in any order, and from a Durable Object, which keeps one person's current state. A tool's description decides which tool the model picks, and every run stays locked to its own company
- **What was hard, and how I got past it:** The difference of the queue and the durable object and the concept of idempotent
- **What I will learn next on my own:** I will learn to apply the workflow in my annual return filing automation application
