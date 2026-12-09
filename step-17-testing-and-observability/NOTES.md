# Step 17 notes: Testing, evals and observability

**Live MCP URL:** https://learn-mcp-step-17.shaidera-us.workers.dev/mcp (checked by hand in Claude on 8 December 2026)

> Fill every `_( … )_` in your own words. This file is how a reviewer sees that you understood the step, not just
> that it runs. Claude wrote the code and the structure; the thinking in these blanks has to be yours.

## What this step does

Stockroom ships changes every week and can't afford a reworded tool description that silently breaks a customer's
workflow. Step 17 adds nothing a customer sees. It adds the checks that let you change the server with confidence.

| Layer | What it catches | Where |
| --- | --- | --- |
| Unit and integration tests | Broken code, broken sign-in, one company seeing another's data | `tests\` (342 tests, in the Workers runtime), run in CI on every push |
| Contract test | A tool's name, description or schema changed without anyone noticing | `tests\contract.test.ts`, `evals\tools.snapshot.json` |
| Evals | The model stops choosing the right tool, or the right arguments | `evals\prompts.json`, `npm run evals` |
| Manual pass | What no script sees: the real apps, the screens | `evals\manual-pass.md` |
| Logs, traces, metrics | What happened, and where the time went, once real users arrive | `src\telemetry.ts`, `OBSERVABILITY.md` |
| Architecture check | A change that opens a door it should not (the AI-written change nobody read) | `ARCHITECTURE.md`, `scripts\check-architecture.sh` |

## In my own words

**The difference between a test and an eval:**  A test checks that the code does the right thing, like a trial balance checking that the sums add up. An eval checks that the AI picks the right tool from my descriptions, like handing a new clerk real invoices to see which ledger each one goes into. A reworded description can break the second without breaking the first, so I need both.

**Why the log line for a tool call has no arguments and no results in it:** Logs are stored in a dashboard that many people and tools can read. Arguments and results hold customers' names, amounts and sometimes secrets, so they must never be copied there. The log line keeps only who, which tool, how long and whether it worked, which is enough to find a problem, like a time sheet that records hours worked but not the content of the work. 

## Tests

Expected: **342** (314 from step 16, plus 12 in `telemetry.test.ts`, 7 in `contract.test.ts` and 9 in `evals.test.ts`).
`npm run db:check`: **118**. `npm run security:check`, `npm run architecture:check`, `npm run architecture:selftest`
and `npm run evals:check`: pass.

`npm test` on December 08, 2026, against the step-17-dev branch:342 passed.npm run db:check: 118 passed

CI: _ https://github.com/ShabanaHaider/learn-mcp/actions/runs/48298478368 (green on 2026-12-09). The cross-tenant suite (`tests\tenancy\`) is part of every CI run.

## The architecture check

**The failure it printed when I added the driver import on purpose** 

```text
 [rule R1] src/sales.ts:12: imports the Postgres driver. Only src/db.ts may: use forTenant() from ./db.
```

I removed the line again and the check passed: _( yes )_.

### My architecture decisions

Claude proposed these eight rules from what the code does today. The decision is mine.

| Rule | Keep / change / drop | Why, in one sentence of my own |
| --- | --- | --- |
| R1 only `src/db.ts` imports the Postgres driver | _(keep )_ | _(it is the one place that sets the company before any query, so no other file can skip the company wall )_ |
| R2 only `src/db.ts` opens a transaction or sets the company | _(keep )_ | _(The company is set once per transaction in one place, like one till-opening procedure, so no query can run without a company )_ |
| R3 only the tenant and settings modules use the KV cache, with keys from `tenantKey()` | _(keep )_ | _(Cache keys are always built in one place and start with the company, so two companies can never share a cached answer )_ |
| R4 only `src/user-state.ts` builds Durable Object IDs | _(keep )_ | _(The durable object (notebook) for each person is named from the company and the user, in one place, so one company can never open another company's notebook )_ |
| R5 only `auth.ts` and `confirm.ts` read secrets | _(keep )_ | _(auth.ts and confirm.ts read secrets, and that is true except for one file. src/events.ts reads the sign-in secret (BETTER_AUTH_SECRET) to sign event cursors and Fewer places that read a secret means fewer places it can leak from. I will fix events.ts in step 18 by giving cursors their own secret, then remove the exception from R5 )_ |
| R6 no tool input takes a company or user ID | _(keep )_ | _(No tool takes a company or user ID as input. The company and the person always come from the verified sign-in token, so a model, or text it has read, can never choose whose data to see. It's like a cashier who takes the customer's identity from their card, never from what they say )_ |
| R7 widgets, server, tests and scripts import in one direction only | _(keep)_ | _(Widgets and the server share nothing except tool results, and the live server never depends on test or script code. )_ |
| R8 only `telemetry.ts` calls the tracing API | _(keep )_ | _( A span is one timed step of a request, with small labels. All spans are created through one function, span(), in telemetry.ts, which makes them easy to find and review. span() does not filter the labels it is given, so I must read the labels whenever a span is added.)_ |

**The known exception** (`src\events.ts` reads `BETTER_AUTH_SECRET`) I accept this for now and plan to change it later, by giving event cursors their own secret, in a separate commit from the rule change. Using the same secret for two jobs is risky because if the sign-in secret leaked or were rotated, the cursors would be affected too.

**What the check cannot catch:**  It reads text only, so it misses a rule broken in a roundabout way, and it cannot judge what a value means, such as whether a cache key really starts with the company. Reviews and the cross-tenant tests have to cover those.

## Evals

**Automated run**  8 December 2026, model claude-sonnet-5-5, choice-only. Run 1: 23 passed, 1 overlap, 6 failed. Run 2: 25 passed, 0 overlap, 5 failed. Prompts 3 and 25 changed between runs, so the model is not perfectly repeatable. Five failed both times: 10, 12, 15, 16 (the model looked something up before acting) and 19 (no tool called). I have not changed any description yet." . Results are in
`evals\results\automated.md`.

**Manual pass** (`evals\manual-pass.md`):

| | Claude |
| --- | --- | --- |
| First pass: PASS out of 30 |27 |
| Final: PASS out of 30 |30 |
 
| | ChatGPT |
| --- | --- | |
| First pass: PASS out of 30 |30 |30 |
| Final: PASS out of 30 | | |





### The review of the whole tool set (my decisions)

For each pair I suspected of overlapping (see `evals\README.md`), what the results showed and what I decided:

| Pair | What happened in the results | My decision (merge / rename / reword / leave) and why |
| --- | --- | --- |
| `get_sales_summary` and `answer_business_question` | _( Prompt 2 passed in both runs. Prompt 3 chose answer_business_question in run 1 (overlap) and get_sales_summary in run 2. A small, occasional overlap.)_ | _( Leave)_ |
| `generate_sales_report` and `start_sales_report` | _(Prompt 16 failed in both runs. The model called get_company_settings first (to check the fiscal year start) and never chose either report tool. So no overlap between the two showed )_ | _( Decide after the manual pass. If Claude and ChatGPT also look up settings first, I may add a sentence to the description saying the fiscal year is already handled. If they go straight to the report, I will leave it as it is)_ |
| `list_recent_events` and `list_orders` | _(Prompt 9 ("what's new?") chose list_recent_events in both runs, so no overlap with list_orders showed. Prompt 10 (sales target) chose get_company_playbook in both runs instead of list_recent_events. )_ | _(Leave for now. I will check in the manual pass whether Claude and ChatGPT pick list_recent_events for prompts 9 and 10. )_ |
| `open_order_form`, `add_to_draft`, `create_order` | _(Prompt 11 ("I want to enter a new order for Lahore Traders...") chose open_order_form in both runs, as intended. Prompt 12 ("Start an order for me: 10 bags of basmati rice...") expected add_to_draft, but the model chose find_products in both runs. create_order was never chosen in either run. )_ | _(The three tools did not get mixed up. The model's problem in prompt 12 is that it looks up the exact product name first. I will see what Claude and ChatGPT do in the manual pass.Leave for now )_ |
| `describe_schema` and `compare_designs` | _(Prompt 30 ("What tables are in our sales database, and how are they connected?") chose describe_schema in both runs, as expected. compare_designs was never chosen, so no mix-up showed. )_ | _( Leave)_ |

Description changes I made after a failure, and the result after: None so far. I made no description changes after the automated runs: 5 prompts failed both times (10, 12, 15, 16, 19), but in most the model looked something up first, which looks careful rather than wrong. I will decide after the manual pass in Claude and ChatGPT 

## Observability

What I saw in the Cloudflare dashboard (screenshots in this folder):

- **Logs:** The Events view for learn-mcp-step-17 showed 18 successes and 1 error during my testing. Opening a row showed a tool_call line: tool "get_report_status", outcome "ok", durationMs 1654, with my orgId, userId and a requestId. It holds no arguments or results, which is on purpose. Another row, "approve_report", ran ok in 1030 ms, and "find_products" ran ok in 1118 ms

- **A trace:** - **A trace:** I opened the POST /mcp call at 15:15:57 (1.75 s in total, 6 spans). The widest child box was db.transaction at 963 ms, and all of that time was a single "connect" span, so the wait was the database connection and not the query itself. The role check in D1 took 246 ms, and the two KV calls took 116 ms and 182 ms. _( the tool and which child box was widest: database, queue, other? )_

- **Metrics:** - **Metrics:** 635 invocations and 821 subrequests in the last 24 hours. Errors: 0 (the Metrics tab counts only uncaught Worker errors, so my one logged error row does not appear there). CPU time 24 ms in total, with a median of 18 ms per request. Wall time 1.9 s. Error rate 0%. Subrequests went to claude.ai (9) and chatgpt.com (6).

**The five questions on one real call** (from `OBSERVABILITY.md`): 
1. Did the request reach us? Yes. A tool_call line exists for my company at 14:40 Pakistan time.
2. Did it get past the rules? Yes. The outcome was "ok", not "refused", so no rule blocked it.
3. Did the tool fail? No. The outcome was "ok" (no error or errorType).
4. Was it slow? 1,030 ms. _( add after viewing the trace: which child span was widest )_
5. Who did it? My user, shown by userId in the line. The audit log (list_audit_log) also records who, which tool and whether it was allowed.

## Practice questions

Practice:1B,2C,3B,4D,5C,6D,7B,8A,9D,10A SCORE 7/10

## Tenant isolation and authority at run time

The cross-tenant suite runs in CI on every push (`tests\tenancy\`). **My tenant-isolation decision** (one tool, one
decision, in your own words, for the project defence): ## Tenant isolation and authority at run time

The cross-tenant suite runs in CI on every push (`tests\tenancy\`). **My tenant-isolation decision** (one tool, one
decision, in your own words, for the project defence):

The tool I chose is list_orders. The decision: the server takes the company from the verified sign-in, never from anything the person types, and the tool has no company field at all.
Why it matters: if the tool accepted a company ID, a person could type another company's ID and see that company's orders.
How I know it works: company A is signed in and asks for company B's customer name, order number and order ID. Nothing comes back. That is what the cross-tenant test checks, and it passes in `npm test`

## Screenshots

`claude.png`, `chatgpt.png`, and CI, evals and trace: _( one file of chatgpt, six png files of claude, two files of evals, metrics, trace and CI )_

## Reflection

- **What I learned:** ## Reflection 

- **What I learned:** A server is not finished when the code works. I need proof that it behaves: tests that run on every push, evals that check whether Claude picks the right tool, and logs and traces that show what really happened. A rule is only useful if a check enforces it, like the architecture check that failed when I broke R1 on purpose. And a tool's description works like instructions: Claude and ChatGPT chose tools by reading it.I learned to fill the manual-pass.md. I only run final for the cases in chatgpt and claude which tool is not invoked properly in first run after making the desired changes. I also check cloudflare for knowing the actual tool invoked confirmation by opening the time stamp.
- **What was hard and how I got past it:** The setup was hardest: placeholders in the wrangler file, the Hyperdrive ID, and editing the wrong step's file by mistake. I got past it by reading each error message, fixing one thing at a time, and discarding my wrong change in GitHub Desktop. Reading the manual pass was hard too, because a "no" did not always mean a bug. Sometimes there was no data, a made-up ID, or a safety confirmation, and I worked out which by checking the log.
- **What I will learn next on my own:** how to read Cloudflare traces more fully (why the database connect step took most of the time), how to seed realistic data so the evals test real answers, and how to fix the one known exception in the architecture rules.

