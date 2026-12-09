# Step 17: setting it up on your computer

All commands are for **PowerShell**. Paste one line at a time. Lines starting with `#` are notes.

> 🔒 **Golden rule:** connection strings, passwords and API keys go only into Notepad, `.dev.vars` or a PowerShell `$env:` line. Never paste them into a chat, an issue or GitHub.

**What's new, in one picture.** Steps 1 to 16 built the books and the controls. Step 17 is the **quality department**: it proves the books balance on every change, checks that the staff pick the right ledger, keeps a time sheet, and writes down who may open which door. It adds **no new business feature**.

| Accounting picture | Step 17 |
| --- | --- |
| The month-end **trial balance**, run before anything is signed off | **Tests** run on every change, in CI (GitHub runs them for you on every push). 342 now, 28 new |
| A new clerk is handed **ten real invoices** to see which ledger each goes in | **Evals**: 30 realistic requests, and we check which tool the AI picks. Re-run them after rewording any tool |
| A **time sheet** for every job: who, how long, did it go wrong | **Structured logs**: one line per tool call. **Traces**: the timeline of one call, with the database and queue time as separate boxes |
| The **chart of authorities** ("only the cashier opens the till") and an auditor who walks the building | `ARCHITECTURE.md` (8 rules) and `scripts\check-architecture.sh`, which fails any change that opens the wrong door |
| A **price list that is checked** against what the sales team really quotes | A **snapshot** of the tool list. If a tool's name or description changes, a test fails until you refresh it on purpose |

The two test companies stay the same: **Hassan Wholesale** (shared tier, in Claude) and **Indus Retail** (dedicated tier, in ChatGPT).

## 0. What I could check, and what I could not

I ran everything on a local Postgres 16 with pgvector, set up to look like Neon (an owner that is not a superuser, the connector role, row-level security): **342 tests passed**, the type check is clean, `evals:check` passes, the architecture check passes and its self-test shows it **fails** when each rule is broken. I could **not** deploy, reach your Neon or Cloudflare accounts, call Claude's API, or press buttons in Claude or ChatGPT. So **the live parts below (deploy, the dashboard, the evals that call a model, the manual pass, the screenshots) are yours to run**, and I have marked where I expect a surprise. If something fails, copy the **error message only** into this thread.

## 1. The files are already in place

I put the code into `D:\projects\learn-mcp\step-17-testing-and-observability` (a copy of your step 16, renamed to step 17). The bootcamp's `README.md` there is unchanged. Install the packages and build once:

```powershell
cd D:\projects\learn-mcp\step-17-testing-and-observability
npm install
npm run build
```

New and changed files, so you know where to look:

| File | What it is |
| --- | --- |
| `src\telemetry.ts` | **New.** The log line written for every tool call, and `span()` for the trace boxes |
| `src\audit-codes.ts` | **New, tiny.** Two helpers moved out of `audit.ts` so telemetry can use them without a loop |
| `src\index.ts`, `src\db.ts`, `src\events.ts`, `src\imports.ts`, `src\reports.ts` | A few lines each: the guard around every tool now logs and traces; the database transaction, the two queue sends and the Workflow start are spans |
| `wrangler.jsonc` | Renamed to step 17, **new placeholders** for this step's own D1, KV and Hyperdrive, and the `observability` block now turns on traces |
| `tests\telemetry.test.ts`, `tests\contract.test.ts`, `tests\evals.test.ts` | **New.** 28 tests (see section 5) |
| `evals\prompts.json` | **New.** The 30 prompts, each with the expected tool, arguments and screen |
| `evals\tools.snapshot.json` | **New.** The tool list as the model sees it (kept in step with the code by a test) |
| `evals\eval-lib.js`, `scripts\run-evals.mjs`, `scripts\snapshot-tools.mjs` | **New.** The judge, the script that runs the evals, and the script that refreshes the snapshot |
| `evals\manual-pass.md` | **New.** The table you fill in while you try the 30 prompts in Claude and ChatGPT |
| `ARCHITECTURE.md`, `scripts\check-architecture.sh`, `scripts\test-architecture.sh`, `scripts\run-architecture-check.mjs` | **New.** The rules, the check, its self-test, and a small runner that finds bash on Windows |
| `OBSERVABILITY.md` | **New.** Where to look when something breaks |
| `..\.github\workflows\step-17-ci.yml` | **New.** CI: the type check, the evals consistency check, the architecture check and the whole test suite on every push |
| `vitest.config.ts`, `scripts\app-role.mjs` | Small changes so CI (which has no `.dev.vars`) and a local database without TLS both work. Nothing changes on your computer |

As in steps 14 to 16, `compatibility_date` stays `2026-12-04`, because the Workers runtime that comes with our pinned Wrangler does not know later dates yet.

## 2. You need bash (for the architecture check)

The check is a bash script. On Windows, bash comes with **Git for Windows** ("Git Bash"). Check:

```powershell
& "$env:ProgramFiles\Git\bin\bash.exe" --version
```

If you see a version, carry on. If it says it cannot find the file, install [Git for Windows](https://git-scm.com/download/win) (keep every default), **close and reopen PowerShell**, and run the line again. (If you do not install it, `npm test` will stop at the architecture check on purpose: a check that is skipped proves nothing.)

## 3. Neon: make room, then two new branches

Everything happens in your **second** Neon project, `stockroom-steps-13-on`.

1. **Branches**: delete **`step-16-dev`** (a free project has room for 10 branches; keep `step-16` and the older ones, because grading happens after all the steps). If Neon says you have no room, also delete the oldest `-dev` branch you no longer need.
2. **New branch**: name it `step-17`, parent **`step-16`**. It starts as a copy of step 16's live database (tables up to `0015`, plus the dedicated database `stockroom_dedicated_1`).
3. **New branch**: name it `step-17-dev`, parent **`step-17`**.

Then click **Connect**, pick the branch, keep the database **neondb** and the role **neondb_owner**, and copy the `postgresql://` string. Keep two strings in Notepad: the **step-17-dev** owner string (testing on your computer) and the **step-17** owner string (the live server).

## 4. A sign-in database (D1), a cache (KV), and four queues

Wrangler is logged into your **second** Cloudflare account (`shaidera-us`). Check with `npx wrangler whoami`. The free plan allows 10 D1 databases: `npx wrangler d1 list` shows how many you have. If you already have 10, stop and read `docs\costs-and-cleanup.md`.

```powershell
npx wrangler d1 create learn-mcp-step-17-auth
```

Answer **No** if asked to add it to your config. In `wrangler.jsonc` replace `PASTE-YOUR-D1-ID-HERE` with the `database_id` it printed.

```powershell
npx wrangler kv namespace create learn-mcp-step-17-cache
```

Answer **No**, and replace `PASTE-YOUR-KV-ID-HERE` with the `id`. Then create the sign-in tables and the four queues (step 17 names):

```powershell
npx wrangler d1 migrations apply learn-mcp-step-17-auth --remote
npx wrangler queues create learn-mcp-step-17-order-imports
npx wrangler queues create learn-mcp-step-17-order-imports-dlq
npx wrangler queues create learn-mcp-step-17-events
npx wrangler queues create learn-mcp-step-17-events-dlq
```

(Leave the two `PASTE-YOUR-...HYPERDRIVE...` placeholders alone. Section 8 fills them in.)

## 5. Your local secrets file (.dev.vars) and the tests

I do **not** make this file for you, because it holds secrets. Copy your step 16 one, then change **three** things:

```powershell
Copy-Item ..\step-16-security-hardening\.dev.vars .dev.vars
notepad .dev.vars
```

1. Replace the `DATABASE_URL=` value with your **step-17-dev** owner string.
2. Replace `BETTER_AUTH_SECRET=` with a **new** random string. To make one: `[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }))`
3. Replace `CONFIRM_SECRET=` with **another** new random string (a different result).

Keep the two Workers AI lines. Save and close. (The Anthropic key for the evals comes in section 7.) Then:

```powershell
npm run db:migrate
npm run db:app-role dev
npm run db:check
npm run security:check
npm run architecture:check
npm run architecture:selftest
npm run evals:check
npm run typecheck
npm test
```

What you should see:

- `db:migrate`: **skips** `0001` to `0015` in both databases (this step adds no migration).
- `db:app-role dev`: "stockroom_app can log in". `db:check`: **All 118 checks passed**.
- `security:check`: passed. `architecture:check`: **Architecture check passed: rules R1 to R8**.
- `architecture:selftest`: eleven lines starting `caught`, then **Self-test passed**. That is the proof that the check can fail.
- `evals:check`: **Eval set is consistent: 30 prompts, 31 tools**.
- `npm test`: **342 passed** (26 files): 314 from step 16 plus 28 new. As before, red lines such as `Engine was never started` are expected.

The 28 new tests prove:

- **Logs (12 tests):** a log line has exactly the promised fields and never the call's arguments; free text and error messages cannot get in; a call that crashes still writes one line and still crashes; the **request ID links** the arrival line, the tool line and the answer line; a secret-looking search text appears in **no** log line.
- **Contract (7 tests):** the tool list equals the snapshot (change a description and this fails until you refresh it); every description is at least 80 characters; every tool says whether it only reads; a tool that changes data never needs only the read scope; every security rule belongs to a real tool; **no tool takes a company or user ID**; names are plain and unique.
- **Evals (9 tests):** the 30 prompts point at real tools, real arguments and the right screens; the checker catches a broken file; the judge separates pass, overlap, wrong arguments, wrong tool and no tool; nothing that changes data can run through the connector.

## 6. Run the architecture check, and break it on purpose

The step asks you to **see it fail**. Open `src\sales.ts` in Notepad and add this line at the very top, **without committing**:

```ts
import { Client } from "pg";
```

Save, then run:

```powershell
npm run architecture:check
```

**Expected:** it fails and prints `[rule R1] src/sales.ts:1: imports the Postgres driver. Only src/db.ts may...`. **Copy that failure into `NOTES.md`.** Then delete the line, save, and run the check again: it must pass. (If it did **not** fail, tell me: then the rule is not enforced.)

Now **you decide** the rules: open `ARCHITECTURE.md`, and in `NOTES.md` write *keep*, *change* or *drop* for each of R1 to R8, with one sentence of why. I proposed them from what the code does; they become yours only when you decide. Also read **Known exceptions**: the check found real code (`src\events.ts`) that breaks my own R5, and I recorded it as an exception instead of hiding it. Decide whether to fix it in step 18 (give cursors their own secret).

## 7. The evals: the 30 prompts

Read `evals\README.md` first (2 minutes). Then choose:

**Option A: with Claude API credits (costs a small amount per run).** Get an API key at console.anthropic.com, **API keys**. Open `.dev.vars` and replace `ANTHROPIC_API_KEY=` with it. Then:

```powershell
npm run evals -- choice
```

This is **part 1, choice only**: nothing runs, the model only says which tool it would call. It reads the tool list from `evals\tools.snapshot.json`. It writes `evals\results\automated.md`. Read the table: **PASS**, **OVERLAP** (a tool I listed as an acceptable alternative: not wrong, but a sign two tools do one job) and **FAIL**.

*Part 2 (optional, the tools really run on your staging data):* deploy first (section 8), then get an access token for your server: run `npx @modelcontextprotocol/inspector`, choose **Streamable HTTP**, enter your `/mcp` URL, connect and sign in; the Inspector's authentication panel shows the access token. Put it in `.dev.vars` as `STAGING_MCP_URL=` and `STAGING_MCP_TOKEN=` (uncomment those lines), then `npm run evals`. The token lasts about an hour. Only read-only tools are switched on for this run.

**Option B: no API credits.** The step allows a complete manual pass instead: all 30 prompts in both apps, with first-pass and final results in `evals\manual-pass.md`, the `npm run evals` script still in the folder (it is), and the reason in `NOTES.md`. See [the zero-cost workflow](../docs/quratulain-zero-cost-ai-workflow.md).

**Then review the whole tool set** (do this in a thread with me): look at the results and at my list of **overlap suspects** in `evals\README.md`. I propose merging, renaming or removing; **you decide each one**. Do not change any tool description until you have the first-pass results, or the "first pass" column in the manual table means nothing. After any change: `npm run evals:snapshot`, look at the change in GitHub Desktop, run the tests, run the evals again.

## 8. Set up the step-17 branch (the live one), Hyperdrive, deploy

Run every command in this **same window** (the `$env:` line lasts only for that window):

```powershell
$env:DATABASE_URL = "PASTE-THE-STEP-17-OWNER-CONNECTION-STRING-HERE"
npm run db:migrate
npm run db:app-role production
npm run db:check
npm run hyperdrive:create
npx wrangler secret put BETTER_AUTH_SECRET
# paste a NEW random string
npx wrangler secret put CONFIRM_SECRET
# paste ANOTHER new random string, different from the one above
npm run deploy
```

`hyperdrive:create` makes `learn-mcp-step-17` and `learn-mcp-step-17-dedicated-1` (caching **off**) and writes their ids into `wrangler.jsonc`. `deploy` prints `https://learn-mcp-step-17.shaidera-us.workers.dev`. Look in the list for the queues, the Workflow, the `*/5 * * * *` schedule, and an **observability** line.

## 9. Your two companies, then the manual pass

1. **Claude:** add `https://learn-mcp-step-17.shaidera-us.workers.dev/mcp` as a custom connector and sign up as `aamirhassan@hassan-wholesale.example` (a new sign-in database, so a new account). Turn off your step 16 connector in the chat you test in (same tool names).
2. Load the data (same window):

```powershell
npm run db:seed aamirhassan@hassan-wholesale.example
npm run embed aamirhassan@hassan-wholesale.example hassan-wholesale
```

3. **ChatGPT:** open `https://learn-mcp-step-17.shaidera-us.workers.dev/sign-in`, create `imran3@indus-retail.example`, then:

```powershell
npm run tenant:dedicated imran3@indus-retail.example
npm run db:seed imran3@indus-retail.example
npm run embed imran3@indus-retail.example indus-retail
```

   Connect the same `/mcp` URL in ChatGPT (**Plugins**, custom MCP server) as Imran, with only the Step 17 app connected.
4. **The manual pass:** open `evals\manual-pass.md` and follow it: the 30 prompts, typed as written, in Claude and in ChatGPT, **first pass** then **final**. It takes about an hour each. It is the only check that sees the screens.

## 10. See your logs, a trace and the metrics

After a few tool calls from Claude and ChatGPT (the manual pass is plenty):

1. Cloudflare dashboard, **Workers & Pages**, **learn-mcp-step-17**, **Observability**. In **Events**, search for `tool_call`: you should see one line per call. Click one: `tool`, `orgId`, `userId`, `durationMs`, `outcome`.
2. Open **Traces**, pick one for a `list_orders` or `get_sales_summary` call, and find the `tool …` span and the `db.transaction` box inside it. **Screenshot it** (crop out anything private).
3. Open the Worker's **Metrics** and note requests, errors and CPU time.
4. Read `OBSERVABILITY.md` and try the five questions on one real call.

> If **Traces** shows nothing: traces take a minute or two, and need the `traces` setting in `wrangler.jsonc` (already there). If still empty, tell me what the dashboard shows.

## 11. CI

Pushing to your fork starts **Step 17 tests** (GitHub, **Actions** tab). It needs no secrets. The first run takes about 6 to 10 minutes. It runs: type check, `evals:check`, the architecture check and its self-test, then `npm test` (including the cross-tenant suite). If it goes red, open the failed step and copy the error message into this thread. **Screenshot a green run** (the evals results and the trace from section 10 are the other two screenshots; save all as `claude.png`, `chatgpt.png` and, if you like, `ci.png`, `evals.png`, `trace.png` in this folder).

## 12. Finish: notes, commit, tag, submit

1. Open `NOTES.md` and fill every `_( … )_` **in your own words**.
2. **GitHub Desktop**: in **Changes** you should see the new step-17 files **and** `.github\workflows\step-17-ci.yml`. **Check that `.dev.vars` and `.secrets` are not in the list.** Summary `step-17: tests, evals and observability`, **Commit to main**, **Push origin**.
3. **History**, right-click the commit, **Create Tag…**, `step-17-done`, then **Push origin** again.
4. Update your answer in the [submission form](https://forms.gle/u1m8F7UjDJxk3J9M6): fork URL, last step (17), and `https://learn-mcp-step-17.shaidera-us.workers.dev/mcp`.

## If something goes wrong

| What you see | What it means | What to do |
| --- | --- | --- |
| `The architecture check needs bash` | Git Bash was not found | Section 2 |
| `npm run evals:check` lists a problem | A prompt names a tool or screen that is no longer right | Fix `evals\prompts.json`, or if you changed a tool on purpose, run `npm run evals:snapshot` first |
| `npm test` fails in `contract.test.ts` "matches the committed snapshot" | A tool's name, description or schema changed | If on purpose: `npm run evals:snapshot`, review the change in GitHub Desktop, run `npm run evals` |
| `ANTHROPIC_API_KEY is not set` | No key in `.dev.vars` | Section 7, option A, or do the manual pass |
| `tools/list answered 401` in part 1 or 2 | The staging token expired | Get a fresh token from the Inspector |
| CI fails on `permission denied to create extension "vector"` | The CI database setup step did not run | Check the workflow file is unchanged |
| Rate limit or confirmation messages during the manual pass | Step 16's controls working | Wait, or type the confirmation word |
