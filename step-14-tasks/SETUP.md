# Step 14: setting it up on your computer

All commands are for **PowerShell**. Paste one line at a time. Lines starting with `#` are notes.

> 🔒 **Golden rule:** connection strings, passwords and API tokens go only into Notepad, `.dev.vars` or a PowerShell `$env:` line. Never paste them into a chat, an issue or GitHub.

**What's new, in one picture.** In step 13 the year-end report already ran in the background (a Cloudflare Workflow), but the model had to use **our own** tools to follow it (`start_sales_report`, then `get_report_status` again and again). Step 14 puts a **standard MCP face** on the same job: the **Tasks extension**. An app that understands tasks can now start, watch, answer and cancel the job without knowing anything about our tools.

| Accounting picture | MCP Tasks |
| --- | --- |
| You hand a job to the back office and get a **numbered receipt** at once | `generate_sales_report` answers in a second with a **task handle**: `resultType: "task"`, a `taskId`, `status: "working"`. The taskId **is** the report ID, which is also the Workflow run's ID |
| You phone the counter with the receipt number: "how far is it?" | `tasks/get` with the taskId: `working` with **real progress** ("Reading orders: 150 of 380 (39%)"), then `completed` with the finished report inside |
| The junior comes back with a question before starting a big job: "this pack covers **18 months**, not 12. Shall I go ahead?" | The task moves to **`input_required`**. Its `inputRequests` holds an **elicitation form** with the question. The Workflow waits (`step.waitForEvent`) and uses no CPU |
| You answer on the same receipt | The app sends your yes or no with **`tasks/update`**. Before reading anything, the job checks that **you are still a member** of the company and that the answer is **yours**. If you were removed in the meantime, the job is **cancelled** with the reason |
| You phone to say "stop, I don't need it" | **`tasks/cancel`**: the report is marked cancelled first, then the **Workflow run is terminated**, so nothing more is read or published |
| Someone else finds your receipt number on the floor | Another company's task ID gets exactly the answer a made-up number gets: "Task not found". Nothing about the job is shown or changed |

**The task is about building the report.** Once its figures are saved, the task is `completed` (and a completed task never changes again). The manager's sign-off is still `approve_report`, exactly as in step 13.

**Apps without tasks** (check ChatGPT in section 9) still work: `generate_sales_report` then answers the step-13 way, with a report ID, and the model follows it with `get_report_status`. A report of more than 12 months then needs your yes **before** it starts (the model asks you in the chat, then calls again with `confirm_long_period: true`). Step 13's `start_sales_report`, `get_report_status` and `approve_report` are unchanged, and `cancel_sales_report` is the fallback for `tasks/cancel`.

**A progress screen.** `generate_sales_report` shows a new **TaskStatus** widget: the stages with ticks, a progress bar of orders read, then the finished report (totals, best month, top products and customers), with a **Cancel report** button while it is still being built.

The two test companies stay the same: **Hassan Wholesale** (shared tier, in Claude) and **Indus Retail** (dedicated tier, in ChatGPT).

## 1. The files are already in place

I put the code into `D:\projects\learn-mcp\step-14-tasks` (a copy of your step 13, renamed to step 14). The bootcamp's `README.md` there is unchanged. Install the packages and build once:

```powershell
cd D:\projects\learn-mcp\step-14-tasks
npm install
npm run build
```

The new and changed files, so you know where to look:

| File | What it is |
| --- | --- |
| `src\tasks.ts` | **New.** The Tasks extension: declares it in `server/discover`, answers `tasks/get`, `tasks/update` and `tasks/cancel`, and turns a report's stage into a task status. The table at the top of the file is the whole mapping |
| `src\reports.ts` | The Workflow gains three steps: `count the orders` (for real progress), and for a long report `ask to confirm the size`, `wait for the person's answer` and `check the answer`. Also any run of months (up to 24), and cancelling |
| `src\index.ts` | Two new tools, `generate_sales_report` (a task, or the fallback) and `cancel_sales_report`. Step 13's report tools are kept |
| `widgets\task-status\` | **New.** The TaskStatus widget (React) |
| `db\migrations\0013_report_tasks.sql` | **New.** Five columns on `sales_reports` (the period's label, the order count, your answer and when, who cancelled) and two new stages, `awaiting_confirmation` and `cancelled` |
| `tests\tasks.test.ts` | **New.** 18 tests (see section 5) |
| `tests\tenancy\cross-tenant-tasks.test.ts` | **New.** 6 tenant-isolation tests for tasks |
| `wrangler.jsonc` | Renamed to step 14, with **new placeholders** for this step's own D1, KV and Hyperdrive, and step-14 queue and Workflow names |
| `TENANCY.md` | A new row for tasks |
| `.dev.vars` | Made for you from step 13's, with a **new** `BETTER_AUTH_SECRET`. You only paste one line (section 4) |

As in step 13, `compatibility_date` stays `2026-12-04`, because the Workers runtime that comes with our pinned Wrangler doesn't know later dates yet.

## 2. Neon: make room, then two new branches

Everything happens in your **second** Neon project, `stockroom-steps-13-on` (the one whose base branch is called `production`).

1. **Branches**, find **`step-13-dev`**, open its menu and **Delete** it. (A free project has room for 10 branches, so we keep only one `-dev` branch at a time. Never delete `step-13` itself: grading happens after all the steps.)
2. **New branch**: name `step-14`, parent **`step-13`**. It starts as a copy of step 13's live database, so it already has the tables up to `0012` and the dedicated database `stockroom_dedicated_1`.
3. **New branch**: name `step-14-dev`, parent **`step-14`**.

Then click **Connect**. Pick the branch, keep the database **neondb** and the role **neondb_owner**, and copy the string that starts with `postgresql://`. Keep two strings in Notepad:

- the **step-14-dev** owner string (for testing on your computer)
- the **step-14** owner string (for the live server)

## 3. A sign-in database (D1), a cache (KV), and the two queues

Wrangler on your computer is logged into your **second** Cloudflare account (the `shaidera-us` one). Check with `npx wrangler whoami` if you are not sure.

```powershell
npx wrangler d1 create learn-mcp-step-14-auth
```

If Wrangler asks whether to add it to your config, answer **No**. Open `wrangler.jsonc` in Notepad and replace `PASTE-YOUR-D1-ID-HERE` with the `database_id` it printed.

```powershell
npx wrangler kv namespace create learn-mcp-step-14-cache
```

Answer **No** if asked. In `wrangler.jsonc`, replace `PASTE-YOUR-KV-ID-HERE` with the `id` it prints. Save, then create the sign-in tables:

```powershell
npx wrangler d1 migrations apply learn-mcp-step-14-auth --remote
```

The import queues from step 12 are still part of the server, with step-14 names, so step 13's queues keep working for grading:

```powershell
npx wrangler queues create learn-mcp-step-14-order-imports
npx wrangler queues create learn-mcp-step-14-order-imports-dlq
```

**Tasks and the Workflow need nothing from you here.** The Workflow (`learn-mcp-step-14-sales-report`) is created by the first deploy, and tasks are just three more MCP methods on the same Worker.

(Leave the two `PASTE-YOUR-...HYPERDRIVE...` placeholders alone. Section 6 fills them in.)

## 4. Your local secrets file (.dev.vars)

I already made `.dev.vars` for you: a copy of step 13's, with a **new** `BETTER_AUTH_SECRET` and your Workers AI lines kept. Open it:

```powershell
notepad .dev.vars
```

Replace `PASTE-YOUR-STEP-14-DEV-OWNER-CONNECTION-STRING-HERE` with your **step-14-dev** owner string. Save and close.

## 5. Set up the dev branch and run the tests

```powershell
npm run db:migrate
npm run db:app-role dev
npm run db:check
npm test
```

What you should see:

- `db:migrate`: for the shared database, then for the dedicated one, it **skips** `0001` to `0012` (already there, copied from step 13) and **applies** `0013_report_tasks.sql`.
- `db:app-role dev`: "stockroom_app can log in".
- `db:check`: **All 98 checks passed (in every tenant database)** (the same as step 13: no new table, only new columns).
- `npm test`: **226 passed** (19 test files). That is 202 from step 13 plus 24 new. You will also see red lines such as `Engine was never started`, `Aborting engine: User called terminate`, `WorkflowTimeoutError` and `Neon timeout`: **those are expected**. They come from the runs the tests stop, time out or break on purpose; what counts is the last line, `226 passed`.

In plain words, the new tests prove:

- **The task, as Claude would drive it:** `generate_sales_report` answers at once with a task handle (`resultType: "task"`), and `tasks/get` finds it straight away. It moves through `working` with real progress messages to `completed`, and the result is the finished report, with the same order count as a direct SQL count. Approving it still works as in step 13, and the completed task stays completed.
- **The question (input_required):** an 18-month report stops before reading anything and asks with an elicitation form ("This sales report covers 18 months..."). **Yes** runs it to the end; **No** cancels it and reads nothing; **no answer in a day** cancels it; an answer to a key that was never asked is ignored.
- **Cancelling:** `tasks/cancel` marks the report cancelled **and the Workflow run ends as terminated**; an answer sent after the cancel changes nothing. Cancelling a task that is already completed changes nothing, and `cancel_sales_report` can still withdraw a report that waits for approval.
- **Never forced on an app that didn't ask:** without the Tasks capability, `generate_sales_report` answers the step-13 way, and a long period needs `confirm_long_period` first.
- **Authority at run time (the checklist item):** the person answers **yes**, is **removed from the company before the run checks the answer**, and the task is **cancelled instead of continuing**, with "removed from the company while it waited", and nothing read. And a person removed with no answer given: the next look at the task (an admin's) cancels it and terminates the run.
- **Tenant isolation (the checklist item):** Imran sending `tasks/get`, `tasks/update` or `tasks/cancel` with Hassan's task ID gets **exactly** the error a made-up ID gets, and Hassan's task still waits for Hassan's answer. The fallback tools say the same.

**What I could check on my side.** Your Neon branches aren't reachable from my workspace, so I ran everything against a local Postgres 16 with pgvector, set up the same way (owner role with BYPASSRLS, the connector role, both tenant databases): **226 passed**, `db:check` **98 passed**, the type check is clean, and `wrangler deploy --dry-run` lists `env.SALES_REPORTS (SalesReportWorkflow) Workflow`. On your step-14-dev branch I expect the same. If anything fails, copy the **error message only** (never your `.dev.vars`) into this thread.

## 6. Set up the step-14 branch (the live one), Hyperdrive, deploy

This puts the step-14 owner string in this PowerShell window only. **Run every command below in this same window**, because the `$env:` line only lasts for that window:

```powershell
$env:DATABASE_URL = "PASTE-THE-STEP-14-OWNER-CONNECTION-STRING-HERE"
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

- `hyperdrive:create` makes `learn-mcp-step-14` and `learn-mcp-step-14-dedicated-1`, both with caching **off**, and writes their ids into `wrangler.jsonc`.
- `deploy` prints your URL: `https://learn-mcp-step-14.shaidera-us.workers.dev`. In its list you should see **`env.SALES_REPORTS (SalesReportWorkflow)  Workflow`**.

## 7. Company A: Hassan Wholesale (shared), in Claude

1. In Claude (**Settings**, **Connectors**, **Add custom connector**), add `https://learn-mcp-step-14.shaidera-us.workers.dev/mcp`. Sign up with `aamirhassan@hassan-wholesale.example` (a new sign-in database, so it's a new account; you are the admin of your company).
2. **Turn off your Step 13 connector** in the chat you test in (the tools menu under the message box). Both have tools with the same names.
3. In the same PowerShell window, load its sample data and policies:

```powershell
npm run db:seed aamirhassan@hassan-wholesale.example
npm run embed aamirhassan@hassan-wholesale.example hassan-wholesale
```

`db:seed` should say **10 customers, 13 products and 158 orders**.

## 8. Company B: Indus Retail (dedicated), in ChatGPT

1. Open `https://learn-mcp-step-14.shaidera-us.workers.dev/sign-in`. Click **New here? Create an account**, name `Imran`, email `imran2@indus-retail.example`.
2. In the same PowerShell window, move it to the dedicated tier **before** seeding, then load its data and policies:

```powershell
npm run tenant:dedicated imran2@indus-retail.example
npm run db:seed imran2@indus-retail.example
npm run embed imran2@indus-retail.example indus-retail
Remove-Item Env:DATABASE_URL
```

3. In ChatGPT (**Plugins**, custom MCP server), connect the same `/mcp` URL and sign in as `imran2@indus-retail.example`. Keep **only the Step 14 app** connected in ChatGPT while you test.

## 9. The test plan: start, watch, answer, cancel, retrieve, in each app

First, look at the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) and write in `NOTES.md` what it says for **Tasks** in Claude and in ChatGPT today. (The bootcamp's README notes that Anthropic made Tasks generally available in Claude on 24 November 2026 for Pro, Max and Ultra plans.) Whatever it says, every test below works: an app without tasks simply gets the fallback.

**In Claude, as Hassan:**

| # | Send this | What you should see |
| --- | --- | --- |
| A. Start and watch | "Generate our sales report for fiscal year 2025-26." | The **TaskStatus** screen appears: ticks moving down the stages and the progress bar filling. If Claude uses tasks, it shows the job as a running task and fetches the result itself; if not, it says it got a report ID and checks with `get_report_status`. Within about 20 seconds: **built, waiting for approval**, with the revenue, best month and top products and customers |
| B. Retrieve | "Show me the finished report again." | The same figures (from the task's result, or from `get_report_status`) |
| C. The question | "Generate a sales report from June 2025 to November 2026." | 18 months, so it asks before reading anything. With tasks: Claude shows a **form** ("This sales report covers 18 months... Do you want to run it?") with a tick box. Tick it and submit: the report runs to the end. Without tasks: the model asks you in words, and runs it after your yes |
| D. Say no | Repeat C with "from May 2025 to November 2026", and this time **untick / decline** | The task ends **cancelled**: "You chose not to run this report". Nothing was read |
| E. Cancel | Repeat C with "from April 2025 to November 2026", and while the question waits, click **Cancel report** on the TaskStatus screen (or ask Claude to cancel it) | **Cancelled**, and in the Cloudflare dashboard (section 10) that run shows as **Terminated** |
| F. Approve | "Approve the fiscal year report for publishing." | As in step 13: it asks you to confirm, then **PUBLISHED** |

**In ChatGPT, as Imran:** do A, C, E and F again. If ChatGPT doesn't support tasks yet, you will see the fallback: a report ID, the same TaskStatus screen polling by itself, the model asking you in words about the 18-month report, and `cancel_sales_report` for E. Indus Retail has its own database, so its figures are its own.

**Optional, the guard rails:** ask for the same period twice (the second time it says one is **already in progress**, same ID); ask for "January 2023 to December 2026" (refused: at most 24 months).

**Screenshots:** save `claude.png` (Claude, as Hassan: the task running with the TaskStatus screen, and finished) and `chatgpt.png` (the same in ChatGPT, as Imran) in the step-14 folder. Add `claude-2.png` for the 18-month question form if you can. Crop out anything private.

## 10. Watch the runs in the Cloudflare dashboard

1. In the Cloudflare dashboard (your second account): **Compute (Workers)**, then **Workflows**. You should see `learn-mcp-step-14-sales-report` (step 13's is still there too).
2. Open it. Each report is an **instance**, named by its report ID, which is the same as the task ID. Open the 18-month one from test C: you see the new steps `count the orders`, `ask to confirm the size`, `wait for the person's answer` and `check the answer`, then the pages.
3. Open the one you cancelled in test E: its status is **Terminated**, and it stopped at `wait for the person's answer`.
4. Optional, to watch live: in a PowerShell window in the step-14 folder run `npx wrangler tail`, then start a report in Claude. You will see `report_started` (with `asTask: true` or `false`, so you can tell whether the app used tasks), `task_get`, `task_update` and `task_cancel` lines with the company and task ID (never the figures). Press **Ctrl+C** to stop.

## 11. Fill in your notes

Open `NOTES.md`. Fill in the lines marked `_( ... )_`: the live URL, your test count and date, the support status from the matrix, what you saw in Claude and ChatGPT and in the dashboard, your practice-question answers, and the three **Reflection** lines in your own words.

## 12. Commit in GitHub Desktop

In the **Changes** list, check that **`.dev.vars`, anything in `.secrets`, and `src/generated` are NOT there**. If any appears, stop and tell me. Then:

1. Commit (for example, "Stockroom Step 14").
2. Tag it `step-14-done`: **History**, right-click the commit, **Create Tag…**.
3. Click **Push origin**.
4. Update your response in the [submission form](https://forms.gle/u1m8F7UjDJxk3J9M6): last step 14, with the step-14 `/mcp` URL.
