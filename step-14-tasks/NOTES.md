# Step 14 notes: Long-running work with Tasks

**Live MCP URL:** https://learn-mcp-step-14.shaidera-us.workers.dev/mcp (deployed 7 Dec 2026; working in ChatGPT, and in Claude for tests A and B)

## What this step does

Stockroom wants its long jobs to show up as **standard MCP tasks**, so Claude can track progress and fetch the result without Stockroom's own status tools. The year-end sales report from step 13 still runs on the same **Cloudflare Workflow**; step 14 puts the **MCP Tasks extension** (`io.modelcontextprotocol/tasks`, 2026-07-28 version) in front of it (`src/tasks.ts`).

| Tool or method | What it does |
| --- | --- |
| `generate_sales_report` | A fiscal year, or any run of months up to 24. If the app declared the Tasks extension **on that request**, it answers at once with a **task handle** (`resultType: "task"`, `taskId`, `status: "working"`). Otherwise it answers the step-13 way, with a `report_id`. Shows the TaskStatus widget |
| `tasks/get` | The task's status, worked out from the `sales_reports` row and the Workflow run (so any copy of the Worker can answer): `working` with real progress ("Reading orders: 150 of 380 (39%)"), `input_required` with a question, `completed` with the report as the result, `cancelled` or `failed` with the reason |
| `tasks/update` | The person's answer to the question. Only the person who started the task may answer |
| `tasks/cancel` | Marks the report cancelled, then **terminates the Workflow run** |
| `cancel_sales_report` | The fallback for apps without tasks (also withdraws a report waiting for approval) |
| `start_sales_report`, `get_report_status`, `approve_report` | Step 13's tools, unchanged: the fallback, and the manager's sign-off |

**Handle to Workflow run.** The task ID, the report ID and the Workflow instance ID are one and the same random UUID. Nothing about a task is kept in the Worker's memory.

**How a report's stage becomes a task status:**

| Report stage | Task status |
| --- | --- |
| `queued`, `reading` | `working` |
| `awaiting_confirmation` (more than 12 months, waiting for the person's yes) | `input_required`, with an elicitation form in `inputRequests` |
| any stage once the figures are saved (`awaiting_approval`, `approved`, `published`...) | `completed`, with the same result as `get_report_status` |
| `cancelled`, or stopped before the figures were saved | `cancelled`, with the reason |
| `failed` (a step kept failing after its retries) | `failed`, with a JSON-RPC error |

**The question (input_required).** A report of more than 12 months, started as a task, pauses before reading anything (`step.waitForEvent`, up to 1 day) and asks: "This sales report covers 18 months... Do you want to run it?" The answer comes back with `tasks/update`. Before the run goes on, it re-checks that the person is **still a member** and that the answer is **theirs**. Apps without tasks must confirm up front instead (`confirm_long_period: true`).

## Tenant isolation and authority at run time

- **Another company's task ID** gets exactly the same JSON-RPC error as a made-up one (`-32602 Task not found`) for `tasks/get`, `tasks/update` and `tasks/cancel`, and its run is never touched (`tests/tenancy/cross-tenant-tasks.test.ts`, 6 tests).
- **Removed while the task waits:** if the person is removed from the company while the task waits for their answer, the task is **cancelled instead of continuing**, with the reason, and nothing is read (`tests/tasks.test.ts` section 6: an answer already on its way when they were removed, and no answer at all).

## Client support (from the client support matrix)

Checked on 7 Dec 2026: the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) has **no Tasks column at all**. It lists only MCP Apps, OAuth Client Credentials, Enterprise-Managed Authorization and Skills, so it says nothing about Tasks in Claude or ChatGPT yet. (The bootcamp README says Anthropic made Tasks generally available in Claude on 24 November 2026 for Pro, Max and Ultra plans.)

The older way in which the app does not support the ticket and gives a report id like a receipt number is a fall back and there is another app which understand the task and tells your server, "I know how to use tickets." So when it asks for a report, the server hands back a ticket straight away.If the app does NOT understand Tasks: that's when it uses the ordinary tools get_report_status to check progress and cancel_sales_report to cancel.If the app understands Tasks: it doesn't need those tools. It uses the ticket's own built-in actions: tasks/get to check progress, tasks/update to answer the question, and tasks/cancel to cancel.

## Tests

Expected: **226** (202 from step 13 + 18 in `tests/tasks.test.ts` + 6 in `tests/tenancy/cross-tenant-tasks.test.ts`). `npm run db:check`: **98 checks**.

`npm test` on 7 Dec 2026, against the step-14-dev branch: **226 tests passed**; 18 of 19 test files passed. One file, `tests/tenancy/cross-tenant-search.test.ts`, could not start because the connection to Neon dropped for a moment ("proxy request failed, cannot connect"); its tests never ran, so they did not fail. Run again on its own: **9 passed** (1 file).

`npm run db:check`: 98: expected 98 checks passed

## What I saw in Claude and ChatGPT

**ChatGPT, as Imran (Indus Retail, dedicated tier): A, C, E and F done** (screenshots `chatgpt.png` and `chatgpt2.png`).
- **A.** "Generate our sales report for fiscal year 2025-26": ChatGPT opened *Generate a sales report (long-running task)*, i.e. `generate_sales_report`, and the **TaskStatus screen** showed the stages and the figures: PKR 1,749,900 from 91 orders, 2,503 units, 9 customers, best month March 2026. Report ID 50d87045.
- **F.** I approved it, `approve_report` ran, and the screen showed **Published** (7 Dec 2026).
- **C.** "Generate a sales report from June 2025 to November 2026": ChatGPT first showed a **"Report period confirmation"** card ("This report covers more than 12 months. Please confirm before I start generating it"). After I confirmed, `generate_sales_report` ran and the TaskStatus screen ticked **"Confirm the 18-month size"**, then built the report: PKR 3,300,060 from 158 orders (all of them), 4,558 units, 9 customers, best month October 2026. Report ID dd79179e, waiting for approval; I chose to keep it pending.
- **E.** _(add: what ChatGPT said after you cancelled the April 2025 to November 2026 report)_
- Hassan's and Imran's figures are the same because `db:seed` copies the same sample data into each company. Imran's copy lives in his own dedicated database, with its own report IDs.

In ChatGPT (fallback), a report over 12 months is confirmed before it starts. I cancelled at the confirmation for April 2025 to November 2026, so no report or Workflow run was created, and Terminated stays at 0 in the dashboard.

**Claude, as Hassan (Hassan Wholesale, shared tier): A and B done; C, D, E, F still to do** (screenshot `claude.png`).
- **A.** `generate_sales_report` ran (its name is on the card); the **TaskStatus screen** showed the ticks, the same totals as above and the Cancel button. Report ID e1829fda, waiting for approval.
- **B.** "Show me the finished report again" called `get_report_status` with the same ID and gave the same figures.
- **C, 7 Dec 2026, about 12:25 PM: blocked by a Claude-side error.** Every tool call failed with *"a temporary error from the safety check"* that Claude runs before each tool call. It happened again in a new chat, even for the read-only `get_report_status`. At the same time the server answered that same call normally from another client, and no new report was created, so the request never reached my server. I will repeat C, D, E and F in Claude later, near the end of the bootcamp, and update this note.

## The runs in the Cloudflare dashboard

I found learn-mcp-step-14-sales-report and there I see the report Id, customer name, status and meaning.I saw the 18-month run. I Click the dd79179e… row in Cloudflare. It Shows the waiting status(waiting for manager approval), steps completed and wall time. Also input and output params and steps history. 



_(where you found learn-mcp-step-14-sales-report, the new steps you saw in the 18-month run, and the status of the run you cancelled)_

## Practice questions

1A,2C,3C,4D,5C,6A,7A,8D,9D,10A Score is 4 out of 10

## Reflection

- **What I learned:**  Tasks is like the ticket you get when you hand in a job at the front desk. When you ask for a long report, the server doesn't make Claude wait. It hands back a ticket (the task ID) right away. Claude can then use that ticket for three things:

Check the job's progress,Answer a question the job asks (tasks/update),Cancel the job (tasks/cancel)
- **What was hard, and how I got past it:** difference between apps which knows ticket and which does not know tickets i.e fall back
- **What I will learn next on my own:** the app does not know tickets in details
