# Step 12: setting it up on your computer

All commands are for **PowerShell**. Paste one line at a time. Lines starting with `#` are notes.

> 🔒 **Golden rule:** connection strings, passwords and API tokens go only into Notepad, `.dev.vars` or a PowerShell `$env:` line. Never paste them into a chat, an issue or GitHub.

**What's new, in one picture.** A new Stockroom customer arrives with years of orders in a spreadsheet. Typing them in one by one is out of the question, and one tool call that tries to save 2,000 orders would run out of time and stop half-way. So the import now works like a **posting clerk with an in-tray**:

| Accounting picture | Cloudflare Queues |
| --- | --- |
| You hand over a stack of vouchers and get a **batch number** on a slip straight away | `bulk_import_orders` checks the file's header, records the import, and returns an **import ID** in a second. No order is saved yet |
| The stack is split into bundles of 50 and put in the clerk's **in-tray** | The rows go on the queue `learn-mcp-step-12-order-imports` as **messages** of 50 rows each (the tool is the **producer**) |
| The clerk takes a few bundles at a time and posts them | The same Worker's `queue()` handler (the **consumer**) gets up to 5 messages at once and writes the orders to Neon |
| Each voucher gets a **tick** or a **red note** ("no such customer") on the batch sheet | Each row gets a line in `import_rows`: *imported* (with its order) or *failed* (with a reason) |
| If a bundle comes back twice, the clerk sees the ticks and doesn't post it again | **At-least-once delivery**: a message can arrive twice, so a row that already has a tick is skipped. No duplicate orders |
| If the ledger is locked, the clerk tries again later | A database problem: the message is **retried** after 10, 20, 40 seconds |
| After 4 failed tries, the bundle goes to the supervisor's **problem tray** | After 3 retries it goes to the **dead-letter queue** (`...-dlq`), whose own consumer marks those rows failed, so the batch is finished, not stuck |
| You ask "how is batch 7 going?" | `get_import_status` shows rows imported, rows failed (with the **row number as in Excel** and what to fix), and whether it has finished |

**Who may import, and when it stops.** Only company **admins** may import. Every bundle carries the **tenant envelope** (company, person, request) from your sign-in, never from the file. Before each bundle is posted, the server checks again in the sign-in database that you are **still** a member and **still** an admin. If you were removed or demoted in the middle of an import, the remaining bundles are refused and the import shows "stopped" with the reason.

The two test companies stay the same: **Hassan Wholesale** (shared tier, in Claude) and **Indus Retail** (dedicated tier, in ChatGPT).

## 1. The files are already in place

I put the code into `D:\projects\learn-mcp\step-12-queues` (a copy of your step 11, renamed to step 12). The bootcamp's `README.md` there is unchanged. Install the packages and build once:

```powershell
cd D:\projects\learn-mcp\step-12-queues
npm install
npm run build
```

The new and changed files, so you know where to look:

| File | What it is |
| --- | --- |
| `src\imports.ts` | **New.** Everything about imports: reading the CSV, starting an import (producer), processing one batch (consumer), the dead-letter consumer and the status. The rules (50 rows a batch, 2,000 rows at most) are at the top |
| `src\index.ts` | Two new tools (`bulk_import_orders`, `get_import_status`) and the `queue()` handler at the bottom, which decides **ack** (done) or **retry** for each message |
| `db\migrations\0011_order_imports.sql` | **New.** The `imports` table (the batch slip) and `import_rows` (the tick list), with row-level security |
| `wrangler.jsonc` | The two queues: the producer binding `ORDER_IMPORTS`, and the consumer settings (batch size 5, wait at most 5 seconds, 3 retries, the dead-letter queue, at most 2 at once), each explained |
| `samples\orders-sample.csv` | **New.** A 14-row sample with 5 deliberately bad rows, for testing in Claude and ChatGPT |
| `tests\imports.test.ts` | **New.** 17 tests (see section 5) |
| `tests\tenancy\cross-tenant-imports.test.ts` | **New.** 7 tenant-isolation tests for imports |
| `db\checks\roles.sql` | Now also checks the two new tables |

As in step 11, `compatibility_date` stays `2026-12-04`, because the Workers runtime that comes with our pinned Wrangler doesn't know later dates yet.

## 2. Two new Neon branches

In the Neon console, go to **Branches**, then **New branch**:

1. `step-12`, made from `step-11`
2. `step-12-dev`, made from `step-12`

Then click **Connect**. Pick the branch, keep the database **neondb** and the role **neondb_owner**, and copy the string that starts with `postgresql://`. Keep two strings in Notepad:

- the **step-12-dev** owner string (for testing on your computer)
- the **step-12** owner string (for the live server)

## 3. A sign-in database (D1), a cache (KV), and the two queues

```powershell
npx wrangler d1 create learn-mcp-step-12-auth
```

If Wrangler asks whether to add it to your config, answer **No**. Open `wrangler.jsonc` in Notepad and replace `PASTE-YOUR-D1-ID-HERE` with the `database_id` it printed.

```powershell
npx wrangler kv namespace create learn-mcp-step-12-cache
```

Answer **No** if asked. In `wrangler.jsonc`, replace `PASTE-YOUR-KV-ID-HERE` with the `id` it prints. Save, then create the sign-in tables:

```powershell
npx wrangler d1 migrations apply learn-mcp-step-12-auth --remote
```

**New: the two queues.** Nothing to paste this time: the queues are found by name.

```powershell
npx wrangler queues create learn-mcp-step-12-order-imports
npx wrangler queues create learn-mcp-step-12-order-imports-dlq
```

Each should say it created the queue. Queues are included in the Workers **free** plan (10,000 operations a day, and messages are kept for 24 hours). One import of 2,000 rows uses about 120 operations, so testing stays free.

(Leave the two `PASTE-YOUR-...HYPERDRIVE...` placeholders alone. Section 6 fills them in.)

If Wrangler says you already have 10 D1 databases (the free limit), stop and tell me: `docs\costs-and-cleanup.md` lists the options, such as deleting step 05's.

## 4. Your local secrets file (.dev.vars)

Start from your step 11 file, then change one line:

```powershell
Copy-Item ..\step-11-durable-objects\.dev.vars .dev.vars
notepad .dev.vars
```

In Notepad, replace the value after `DATABASE_URL=` with your **step-12-dev** owner string. Keep the other lines as they are. Save and close.

## 5. Set up the dev branch and run the tests

```powershell
npm run db:migrate
npm run db:app-role dev
npm run db:check
npm test
```

What you should see:

- `db:migrate`, for each of the two databases: `0001` to `0010` **skip**, then **apply 0011_order_imports.sql**.
- `db:app-role dev`: "stockroom_app can log in".
- `db:check`: **All 92 checks passed (in every tenant database)**. That's 80 from step 11 plus 3 checks for each new table in each database.
- `npm test`: **186 passed** (15 test files). That is 162 from step 11 plus 24 new. It takes a little longer than before, because two tests wait for the local queue to deliver. In plain words, the new tests prove:
  - **Good rows become orders, bad rows are reported.** An 8-row file with a 31 February, an unknown customer, an unknown product, a quantity of 2.5 and a date in the future gives 2 orders and 6 failed rows, each with its row number and reason. Prices come from the catalogue, never from the file.
  - **A batch delivered twice changes nothing**, both one after the other and at exactly the same moment (practice question 10).
  - **The dead-letter queue finishes the job**: when batch 2 of 60 rows "runs out of retries", its 10 rows are marked failed and the import shows finished, with batch 1's 50 orders kept.
  - **Removed mid-import**: after batch 1 of 3, the person is removed from the company. Batches 2 and 3 are refused (not retried), no more orders are written, and the import shows *stopped: no longer a member*. **Demoted** from admin mid-import: the same, with *no longer a company admin*.
  - **Through /mcp, like Claude or ChatGPT**: `bulk_import_orders` answers at once with an import ID; the local queue imports 55 rows in the background, `get_import_status` reports the 2 bad rows; a wrong header is refused straight away; a member gets a 403; the annotations are right.
  - **Tenant isolation**: Imran asking about Hassan's import gets exactly the same answer as for a made-up ID; a queue message with a forged envelope (another company, another person, or a company the person isn't in) writes nothing anywhere; a CSV with an `org_id` column is refused; an `org_id` argument is ignored; Imran's import lands only in his dedicated database.
  - The step 11 rate-limit test now includes `bulk_import_orders` (10 write tools).

**What I could check on my side.** My workspace has no pgvector, so I ran the suite against a plain Postgres with the search tables stubbed out: **all 24 new tests passed**, and so did every older test that doesn't need pgvector (159 passed). The ones that need pgvector (the step 08 search tests and the role check's pgvector line) can only run on Neon, so on your step-12-dev branch I expect **186 passed**. If anything fails, copy the **error message only** (never your `.dev.vars`) into this thread.

## 6. Set up the step-12 branch (the live one), Hyperdrive, deploy

This puts the step-12 owner string in this PowerShell window only. **Run every command below in this same window**, because the `$env:` line only lasts for that window:

```powershell
$env:DATABASE_URL = "PASTE-THE-STEP-12-OWNER-CONNECTION-STRING-HERE"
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

- `hyperdrive:create` makes `learn-mcp-step-12` and `learn-mcp-step-12-dedicated-1`, both with caching **off**, and writes their ids into `wrangler.jsonc`.
- `deploy` prints your URL: `https://learn-mcp-step-12.shabana-haider.workers.dev`. In its list you should now also see **`env.ORDER_IMPORTS (learn-mcp-step-12-order-imports)  Queue`**, and near the end two lines saying the Worker is the **Consumer** of `learn-mcp-step-12-order-imports` and of `learn-mcp-step-12-order-imports-dlq`. If deploy says a queue doesn't exist, go back to section 3 and create it.

## 7. Company A: Hassan Wholesale (shared), in Claude

1. In Claude (**Settings**, **Connectors**, **Add custom connector**), add `https://learn-mcp-step-12.shabana-haider.workers.dev/mcp`. Sign up with `aamirhassan@hassan-wholesale.example` (a new sign-in database, so it's a new account; you are the admin of your company).
2. **Turn off your Step 11 connector** in the chat you test in (the tools menu under the message box). Both have tools with the same names.
3. In the same PowerShell window, load its sample data and policies:

```powershell
npm run db:seed aamirhassan@hassan-wholesale.example
npm run embed aamirhassan@hassan-wholesale.example hassan-wholesale
```

`db:seed` should say **10 customers, 13 products and 158 orders**.

## 8. Company B: Indus Retail (dedicated), in ChatGPT

1. Open `https://learn-mcp-step-12.shabana-haider.workers.dev/sign-in`. Click **New here? Create an account**, name `Imran`, email `imran2@indus-retail.example`.
2. In the same PowerShell window, move it to the dedicated tier **before** seeding, then load its data and policies:

```powershell
npm run tenant:dedicated imran2@indus-retail.example
npm run db:seed imran2@indus-retail.example
npm run embed imran2@indus-retail.example indus-retail
Remove-Item Env:DATABASE_URL
```

3. In ChatGPT (**Plugins**, custom MCP server), connect the same `/mcp` URL and sign in as `imran2@indus-retail.example`. As we learned in step 11, keep **only the Step 12 app** connected in ChatGPT while you test (switch off or remove Step 11).

## 9. Try it in Claude and ChatGPT

Open `samples\orders-sample.csv` in Notepad (not Excel, which may change the dates). It has 14 orders. **Nine are good and five are wrong on purpose:**

| Row (as Excel numbers it) | What's wrong |
| --- | --- |
| 10 | 31 February doesn't exist |
| 11 | "Rawalpindi Bazaar" isn't one of your customers |
| 12 | "Golden Caviar" isn't in your catalogue |
| 13 | the quantity is "two", not a number |
| 14 | the date is in 2030, in the future |

**A. Start the import.** In Claude (as Hassan), type the first line below, then paste the **whole** file content underneath it, and send:

> Import these orders for my company. The file is called orders-sample.csv.
> *(paste the CSV here)*

The model should answer within a few seconds with an **import ID** and say it is running in the background. If it asks you to confirm first, say yes.

**B. Check on it.** Send: "How is my import doing?" (or wait 10 seconds first). You should see **9 imported, 5 failed**, finished, and the five rows above with their reasons. Then ask "Show me my orders from January 2025" to see the new orders (they got new SO- numbers).

**C. In ChatGPT (as Imran)**, do A and B again. Indus Retail has its own database, so its numbers are separate from Hassan's.

**D. Optional: no duplicates.** Ask "Import the same file again". It is a NEW import (a new ID), so the nine good rows are added a second time: that's what the tool's description warns the model about, so a careful model should ask you first. What protects you from duplicates is the *queue* delivering the same batch twice, which the tests prove.

**Screenshots:** save `claude.png` (Claude, as Hassan: the import being started and its status with the failed rows) and `chatgpt.png` (the same in ChatGPT, as Imran) in the step-12 folder. If it doesn't fit in one picture, add `claude-2.png`, `chatgpt-2.png`. Crop out anything private.

## 10. See the queues in the Cloudflare dashboard

1. In the Cloudflare dashboard: **Storage & databases**, then **Queues**. You should see `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq`.
2. Open `learn-mcp-step-12-order-imports`. Look at its **Metrics** (messages sent and processed after your imports; the backlog should be back at 0) and at **Settings** or **Consumers**, where `learn-mcp-step-12` is the consumer with batch size 5, 3 retries and the dead-letter queue.
3. Open the `-dlq` one. It should be **empty**: nothing has failed 4 times. (If it isn't, tell me: it means the database was unreachable.)
4. Optional, to watch the consumer live: in a PowerShell window in the step-12 folder run `npx wrangler tail`, then start an import in Claude. You will see an `import_started` line, then one `import_batch` line per batch with `"imported"` and `"failed"` counts. Press **Ctrl+C** to stop.

The dashboard changes often, so the names may differ slightly; write in `NOTES.md` what you found and where.

## 11. Fill in your notes

Open `NOTES.md`. Fill in the lines marked `_( ... )_`: the live URL, your test count and date, what you saw in Claude and ChatGPT and in the dashboard, your practice-question answers, and the three **Reflection** lines in your own words.

## 12. Commit in GitHub Desktop

In the **Changes** list, check that **`.dev.vars`, anything in `.secrets`, and `src/generated` are NOT there**. If any appears, stop and tell me. Then:

1. Commit (for example, "Stockroom Step 12").
2. Tag it `step-12-done`: **History**, right-click the commit, **Create Tag…**.
3. Click **Push origin**.
4. Update your response in the [submission form](https://forms.gle/u1m8F7UjDJxk3J9M6): last step 12, with the step-12 `/mcp` URL.
