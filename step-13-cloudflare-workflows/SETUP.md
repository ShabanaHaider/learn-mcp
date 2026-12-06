# Step 13: setting it up on your computer

All commands are for **PowerShell**. Paste one line at a time. Lines starting with `#` are notes.

> 🔒 **Golden rule:** connection strings, passwords and API tokens go only into Notepad, `.dev.vars` or a PowerShell `$env:` line. Never paste them into a chat, an issue or GitHub.

**What's new, in one picture.** Stockroom's customers want a **year-end sales report** that a manager signs off before it is published. Adding up a whole year takes time, and the sign-off may take days, so it can't happen inside one tool call. It now runs like **a junior preparing the year-end pack in a working-paper file**:

| Accounting picture | Cloudflare Workflows |
| --- | --- |
| You ask for FY 2025-26's pack and get a **file number** straight away | `start_sales_report` records the report and starts one **run** (an *instance*) of the Workflow, and answers in a second with a **report ID** |
| The junior goes through the invoices **one bundle of 50 at a time**, and writes each bundle's subtotal on a sheet | Each page of 50 orders is a **step** (`step.do`). Cloudflare **saves each step's result**: only the subtotals, never the invoices themselves |
| If the junior is called away mid-way, they come back and **carry on from the next bundle**, not from the start | If the Worker crashes or you redeploy, the run starts again, but **finished steps aren't redone**: their saved subtotals are handed back |
| A short tea break between bundles | `step.sleep("2 seconds")`: the run pauses and uses no CPU |
| If the ledger is locked, try again in a few minutes | A failed step is **retried** 3 times (after 5, 10, 20 seconds). Each step is **idempotent** ("set the subtotal to X", never "add X"), so doing it twice changes nothing |
| The pack is finished and **sits in the manager's tray** | `step.waitForEvent`: the run sleeps (free) until an admin approves, for up to 7 days |
| The manager signs; before filing, someone checks **the signer is still a manager** | `approve_report` sends the approval. The last step re-checks in the sign-in database that the approver is still an **admin** and the person who asked is still a **member**, then publishes |
| "How far is the pack?" | `get_report_status`: the stage, orders read so far, and the summary once ready |

The fiscal year comes from each company's settings (default: starts in **July**). So **2025** means **1 July 2025 to 30 June 2026**. Stockroom's sample data runs from December 2025 to November 2026, so try **2025** (seven months of data) or **2026** (five months so far, marked "figures to date").

The two test companies stay the same: **Hassan Wholesale** (shared tier, in Claude) and **Indus Retail** (dedicated tier, in ChatGPT).

## 1. The files are already in place

I put the code into `D:\projects\learn-mcp\step-13-cloudflare-workflows` (a copy of your step 12, renamed to step 13). The bootcamp's `README.md` there is unchanged. Install the packages and build once:

```powershell
cd D:\projects\learn-mcp\step-13-cloudflare-workflows
npm install
npm run build
```

The new and changed files, so you know where to look:

| File | What it is |
| --- | --- |
| `src\reports.ts` | **New.** Everything about the report: the Workflow class `SalesReportWorkflow` and its steps, starting a report, the status, and approving. The rules (50 orders a page, 3 retries, wait 7 days) are at the top |
| `src\index.ts` | Three new tools (`start_sales_report`, `get_report_status`, `approve_report`), and `export { SalesReportWorkflow }` so Cloudflare can find the class |
| `db\migrations\0012_sales_reports.sql` | **New.** The `sales_reports` table (the working-paper file), with row-level security |
| `wrangler.jsonc` | The Workflow, under `"workflows"`, explained. Also new placeholders for this step's own D1, KV and Hyperdrive, and the queues renamed to step 13 |
| `tests\reports.test.ts` | **New.** 11 tests (see section 5) |
| `tests\tenancy\cross-tenant-reports.test.ts` | **New.** 5 tenant-isolation tests for reports |
| `db\checks\roles.sql`, `TENANCY.md` | Now also cover `sales_reports` |
| `.dev.vars` | Made for you from step 12's, with a **new** `BETTER_AUTH_SECRET`. You only paste one line (section 4) |

As in step 12, `compatibility_date` stays `2026-12-04`, because the Workers runtime that comes with our pinned Wrangler doesn't know later dates yet.

## 2. A second Neon project, with two branches

Your first Neon project is full (the free plan allows 10 branches per project), so steps 13 to 20 live in a **new, free Neon project**. Nothing in the old project changes, so steps 5 to 12 keep working.

1. In the Neon console, open the project menu at the top left and click **New project**. Name it `stockroom-steps-13-on`. Pick the **same region** as your first project (so the Worker's trips to the database stay short), and keep Postgres version as offered. Click **Create**.
2. The new project starts with one empty branch, called `production` (or `main`). Leave it alone.
3. Go to **Branches**, then **New branch**:
   1. `step-13`, made from `production` (or `main`)
   2. `step-13-dev`, made from `step-13`

Then click **Connect**. Pick the branch, keep the database **neondb** and the role **neondb_owner**, and copy the string that starts with `postgresql://`. Keep two strings in Notepad:

- the **step-13-dev** owner string (for testing on your computer)
- the **step-13** owner string (for the live server)

**What's different from before:** these branches start **empty** instead of copied from step 12. That's fine: `npm run db:migrate` rebuilds everything from the migration files (sections 5 and 6), including Stockroom's sample spreadsheet, and `npm run db:seed` and `npm run embed` load each company's data as usual (sections 7 and 8). That's exactly what I tested on my side: a brand-new empty database.

The new project has room for 10 branches: `production`, `step-13` to `step-20`, and ONE dev branch at a time. So when you start each later step, first delete the previous step's `-dev` branch (for example `step-13-dev` before you make `step-14-dev`). Never delete a `step-NN` branch: grading happens after all the steps.

## 3. A sign-in database (D1), a cache (KV), and the two queues

```powershell
npx wrangler d1 create learn-mcp-step-13-auth
```

If Wrangler asks whether to add it to your config, answer **No**. Open `wrangler.jsonc` in Notepad and replace `PASTE-YOUR-D1-ID-HERE` with the `database_id` it printed.

If Wrangler says you already have **10 D1 databases** (the free plan's limit), stop and tell me: `docs\costs-and-cleanup.md` lists the options, such as deleting step 05's.

```powershell
npx wrangler kv namespace create learn-mcp-step-13-cache
```

Answer **No** if asked. In `wrangler.jsonc`, replace `PASTE-YOUR-KV-ID-HERE` with the `id` it prints. Save, then create the sign-in tables:

```powershell
npx wrangler d1 migrations apply learn-mcp-step-13-auth --remote
```

The import queues from step 12 are still part of the server, with step-13 names, so step 12's queues keep working for grading:

```powershell
npx wrangler queues create learn-mcp-step-13-order-imports
npx wrangler queues create learn-mcp-step-13-order-imports-dlq
```

**The Workflow needs nothing from you here.** Like the Durable Object in step 11, it lives inside the Worker, and the first deploy creates it. Workflows are included in the Workers **free** plan (up to 1,024 steps per run and 100 runs at once; a finished run's details are kept 3 days). One report of our sample data uses about 10 steps.

(Leave the two `PASTE-YOUR-...HYPERDRIVE...` placeholders alone. Section 6 fills them in.)

## 4. Your local secrets file (.dev.vars)

I already made `.dev.vars` for you: a copy of step 12's, with a **new** `BETTER_AUTH_SECRET` and your Workers AI lines kept. Open it:

```powershell
notepad .dev.vars
```

Replace `PASTE-YOUR-STEP-13-DEV-OWNER-CONNECTION-STRING-HERE` with your **step-13-dev** owner string. Save and close.

## 5. Set up the dev branch and run the tests

```powershell
npm run db:migrate
npm run db:app-role dev
npm run db:check
npm test
```

What you should see:

- `db:migrate`: for the shared database, then for the dedicated one (it says **created database stockroom_dedicated_1** first), it **applies** all twelve files, `0001` to `0012`, because the new branch is empty.
- `db:app-role dev`: "stockroom_app can log in".
- `db:check`: **All 98 checks passed (in every tenant database)**. That's 92 from step 12 plus 3 for the new table in each database.
- `npm test`: **202 passed** (17 test files). That is 186 from step 12 plus 16 new. You will also see a few red lines saying `Uncaught (in promise) Error: Neon timeout` and `WorkflowTimeoutError`: **those are expected**. They are the failures the tests cause on purpose (below); what counts is the last line, `202 passed`.

In plain words, the new tests prove:

- **The whole job, as Claude would do it:** `start_sales_report` answers at once with a report ID; the run reads the orders 50 at a time (each page is its own saved step); `get_report_status` shows it waiting for approval with figures that **match a direct SQL total** to the paisa; asking again for the same year returns the same report; `approve_report` wakes the run and it is **published**; approving twice is refused politely.
- **A failed step is retried:** page 1 fails twice with "Neon timeout", and the report still comes out right (practice question 5).
- **A step that keeps failing:** page 2 fails every time. The report ends as **failed**, saying which step failed and to start a new report, with no stack trace (practice question 10).
- **Nobody approves in time:** the 7-day wait runs out, the report **expires** unpublished, and its figures are kept.
- **Authority at run time:** the admin approves, is **demoted before the publish step runs**, and the report is **not published** (refused, with the reason). And a person removed before the run starts: **nothing is read**.
- **Roles:** a member may ask for and follow a report, but `approve_report` gives them a 403.
- **Tenant isolation:** Imran asking about, or approving, Hassan's report gets exactly the answer a made-up ID gets, and Hassan's report keeps waiting; a run started with a forged envelope writes nothing anywhere; an `org_id` argument is ignored; Imran's report lands only in his dedicated database.

**What I could check on my side.** Your Neon branches aren't reachable from my workspace, so I ran everything against a local Postgres 16 with pgvector, set up the same way (owner role with BYPASSRLS, the connector role, both tenant databases): **202 passed**, `db:check` **98 passed**, the type check is clean, and `wrangler deploy --dry-run` lists `env.SALES_REPORTS (SalesReportWorkflow) Workflow`. On your step-13-dev branch I expect the same. If anything fails, copy the **error message only** (never your `.dev.vars`) into this thread.

## 6. Set up the step-13 branch (the live one), Hyperdrive, deploy

This puts the step-13 owner string in this PowerShell window only. **Run every command below in this same window**, because the `$env:` line only lasts for that window:

```powershell
$env:DATABASE_URL = "PASTE-THE-STEP-13-OWNER-CONNECTION-STRING-HERE"
npm run db:migrate
npm run db:app-role production
npm run db:check
npm run hyperdrive:create
npx wrangler secret put BETTER_AUTH_SECRET
# paste a NEW random string. Make one with:
# [Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }))
npm run deploy
```

Keep this PowerShell window open for sections 7 and 8.

- `hyperdrive:create` makes `learn-mcp-step-13` and `learn-mcp-step-13-dedicated-1`, both with caching **off**, and writes their ids into `wrangler.jsonc`.
- `deploy` prints your URL: `https://learn-mcp-step-13.shaidera-us.workers.dev`. In its list you should now also see **`env.SALES_REPORTS (SalesReportWorkflow)  Workflow`**, next to the queue lines from step 12.

## 7. Company A: Hassan Wholesale (shared), in Claude

1. In Claude (**Settings**, **Connectors**, **Add custom connector**), add `https://learn-mcp-step-13.shaidera-us.workers.dev/mcp`. Sign up with `aamirhassan@hassan-wholesale.example` (a new sign-in database, so it's a new account; you are the admin of your company).
2. **Turn off your Step 12 connector** in the chat you test in (the tools menu under the message box). Both have tools with the same names.
3. In the same PowerShell window, load its sample data and policies:

```powershell
npm run db:seed aamirhassan@hassan-wholesale.example
npm run embed aamirhassan@hassan-wholesale.example hassan-wholesale
```

`db:seed` should say **10 customers, 13 products and 158 orders**.

## 8. Company B: Indus Retail (dedicated), in ChatGPT

1. Open `https://learn-mcp-step-13.shaidera-us.workers.dev/sign-in`. Click **New here? Create an account**, name `Imran`, email `imran2@indus-retail.example`.
2. In the same PowerShell window, move it to the dedicated tier **before** seeding, then load its data and policies:

```powershell
npm run tenant:dedicated imran2@indus-retail.example
npm run db:seed imran2@indus-retail.example
npm run embed imran2@indus-retail.example indus-retail
Remove-Item Env:DATABASE_URL
```

3. In ChatGPT (**Plugins**, custom MCP server), connect the same `/mcp` URL and sign in as `imran2@indus-retail.example`. Keep **only the Step 13 app** connected in ChatGPT while you test.

## 9. Try it in Claude and ChatGPT

**A. Start the report.** In Claude (as Hassan), send:

> Build our year-end sales report for fiscal year 2025-26.

The model should answer within a few seconds with a **report ID** and say it is being built.

**B. Check on it.** Send: "How is the report doing?" Ask again if it is still reading orders. Within about 10 seconds it should say **waiting for approval**, with the revenue, the best month, and the top products and customers.

**C. Approve it.** Send: "That looks right. Approve it for publishing." A careful model will show you the summary and ask you to confirm first; say yes. Then: "Is it published now?" It should say **PUBLISHED**, approved by you.

**D. In ChatGPT (as Imran)**, do A to C again. Indus Retail has its own database, so its figures are its own.

**E. Optional, try the guard rails:**
- Ask for "the report for 2025" twice: the second time it says one is **already in progress** and gives the same ID.
- Ask for a 2099 report: refused, because that year hasn't started.

**Screenshots:** save `claude.png` (Claude, as Hassan: the report started, its status at "waiting for approval", and "published") and `chatgpt.png` (the same in ChatGPT, as Imran) in the step-13 folder. If it doesn't fit in one picture, add `claude-2.png`, `chatgpt-2.png`. Crop out anything private.

## 10. Watch the runs in the Cloudflare dashboard

1. In the Cloudflare dashboard: **Compute (Workers)**, then **Workflows** (in some accounts it is under **Workers & Pages**, then the **Workflows** tab). You should see `learn-mcp-step-13-sales-report`.
2. Open it. Each report you started is an **instance**, named by its report ID. Open one: you see **every step in order** (`check the request`, `read orders, page 1`, `pause after page 1`, ..., `save the report`, `wait for a manager's approval`, `check the approval and publish`), each with its time and number of attempts. A run waiting for approval shows as **Waiting**; after you approve, **Complete**.
3. **How a failed step is retried:** a real failure is hard to cause on purpose, so the tests do it for you (section 5: page 1 fails twice, then succeeds). In the dashboard, a step that was retried shows more than one attempt. To see what the model is told when a run dies, start a new report for 2026, then in the dashboard **Terminate** its instance before you approve it, and ask Claude for its status: it says the run was stopped and to start a new report.
4. Optional, to watch live: in a PowerShell window in the step-13 folder run `npx wrangler tail`, then start a report in Claude. You will see `report_started`, then `report_approved` and `report_published` lines with the company and report ID (never the figures). Press **Ctrl+C** to stop.

The dashboard changes often, so the names may differ slightly; write in `NOTES.md` what you found and where.

## 11. Fill in your notes

Open `NOTES.md`. Fill in the lines marked `_( ... )_`: the live URL, your test count and date, what you saw in Claude and ChatGPT and in the dashboard, why this is a Workflow and not a queue, your practice-question answers, and the three **Reflection** lines in your own words.

## 12. Commit in GitHub Desktop

In the **Changes** list, check that **`.dev.vars`, anything in `.secrets`, and `src/generated` are NOT there**. If any appears, stop and tell me. Then:

1. Commit (for example, "Stockroom Step 13").
2. Tag it `step-13-done`: **History**, right-click the commit, **Create Tag…**.
3. Click **Push origin**.
4. Update your response in the [submission form](https://forms.gle/u1m8F7UjDJxk3J9M6): last step 13, with the step-13 `/mcp` URL.
