# Step 11: setting it up on your computer

All commands are for **PowerShell**. Paste one line at a time. Lines starting with `#` are notes.

> 🔒 **Golden rule:** connection strings, passwords and API tokens go only into Notepad, `.dev.vars` or a PowerShell `$env:` line. Never paste them into a chat, an issue or GitHub.

**What's new, in one picture.** So far the server has had no memory between messages: each message is handled by a fresh copy of the Worker, which forgets everything when it finishes (that's on purpose, book lesson 17.4). Stockroom now wants two things that need a memory:

1. **A draft order.** A rep says "10 bags of basmati rice", later "add 4 tins of cooking oil", later "it's for Lahore Traders", checks it, then says "submit". The half-finished order has to be kept somewhere between those messages.
2. **An exact rate limit.** One customer's script once hammered the write tools. Now each person may make at most **20 changes a minute**.

Both live in a **Durable Object**. Think of it as **one desk tray per person**, kept by Cloudflare:

| Accounting picture | Durable Object |
| --- | --- |
| Each clerk has their own tray, labelled with the company and their name | One `UserState` object per person per company, named `org:<company>:user:<person>` |
| One clerk handles the tray, one paper at a time | All calls for one name go to one object, one at a time, so two calls can never both "see" the old count |
| Papers stay in the tray overnight | The object's storage survives when nobody is using it |
| A rule: "throw away vouchers left untouched for a day" | An **alarm**: the object wakes itself after 24 hours and clears a stale draft |
| The general ledger | Neon. The draft is **not** the ledger: only `submit_draft` posts the real order there |

**Why the name matters for tenancy.** The tray's label is built by the server from your sign-in (the verified company and user), never from anything typed in the chat. So Hassan can't reach Imran's draft even if the model tried to name it.

**Why `submit_draft` can be retried safely.** Each draft gets a random ID, like a **voucher number**. The order is saved in Neon *with* that number, and only then is the draft cleared. If the line drops between those two steps, a retry finds the order already posted under that voucher number and returns it, instead of posting it twice. (That is the new migration `0010_order_draft_ids.sql`.)

The two test companies stay the same: **Hassan Wholesale** (shared tier, in Claude) and **Indus Retail** (dedicated tier, in ChatGPT).

## 1. The files are already in place

I put the code into `D:\projects\learn-mcp\step-11-durable-objects`. The bootcamp's `README.md` there is unchanged. Install the packages and build once:

```powershell
cd D:\projects\learn-mcp\step-11-durable-objects
npm install
npm run build
```

The new and changed files, so you know where to look:

| File | What it is |
| --- | --- |
| `src\user-state.ts` | **New.** The `UserState` Durable Object: the draft, the rate limit (20 a minute), the submit lock and the 24-hour alarm. The rules are the constants at the top |
| `src\index.ts` | Four new tools (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`), and the rate-limit check at the start of **every** write tool |
| `src\orders.ts` | `submitDraftOrder` (posts a draft once, never twice), and the name and price checks the draft tools use |
| `db\migrations\0010_order_draft_ids.sql` | **New.** Adds `source_draft_id` to `orders`, unique per company (the "voucher number") |
| `wrangler.jsonc` | The `USER_STATE` Durable Object binding and its migration (`new_sqlite_classes`) |
| `tests\user-state.test.ts` | **New.** 14 tests (see section 5) |
| `tests\tenancy\cross-tenant-state.test.ts` | **New.** 5 tenant-isolation tests for the objects |

One small note: `compatibility_date` is `2026-12-04`, not today. The Workers runtime that comes with our pinned Wrangler only knows dates up to 4 December, and refuses a later one.

## 2. Two new Neon branches

In the Neon console, go to **Branches**, then **New branch**:

1. `step-11`, made from `step-10`
2. `step-11-dev`, made from `step-11`

Then click **Connect**. Pick the branch, keep the database **neondb** and the role **neondb_owner**, and copy the string that starts with `postgresql://`. Keep two strings in Notepad:

- the **step-11-dev** owner string (for testing on your computer)
- the **step-11** owner string (for the live server)

## 3. A new sign-in database (D1) and a cache (KV)

```powershell
npx wrangler d1 create learn-mcp-step-11-auth
```

If Wrangler asks whether to add it to your config, answer **No**. Open `wrangler.jsonc` in Notepad and replace `PASTE-YOUR-D1-ID-HERE` with the `database_id` it printed.

```powershell
npx wrangler kv namespace create learn-mcp-step-11-cache
```

Answer **No** if asked. In `wrangler.jsonc`, replace `PASTE-YOUR-KV-ID-HERE` with the `id` it prints. Save, then create the sign-in tables:

```powershell
npx wrangler d1 migrations apply learn-mcp-step-11-auth --remote
```

(Leave the two `PASTE-YOUR-...HYPERDRIVE...` placeholders alone. Section 6 fills them in.)

**The Durable Object needs nothing from you here.** There is no "create" command: the first `npm run deploy` creates it from the `migrations` entry in `wrangler.jsonc`. SQLite-backed Durable Objects are included in the Workers free plan.

If Wrangler says you already have 10 D1 databases (the free limit), stop and tell me: `docs\costs-and-cleanup.md` lists the options, such as deleting step 05's.

## 4. Your local secrets file (.dev.vars)

Start from your step 10 file, then change one line:

```powershell
Copy-Item ..\step-10-skills-over-mcp\.dev.vars .dev.vars
notepad .dev.vars
```

In Notepad, replace the value after `DATABASE_URL=` with your **step-11-dev** owner string. Keep the other lines as they are. Save and close.

## 5. Set up the dev branch and run the tests

```powershell
npm run db:migrate
npm run db:app-role dev
npm run db:check
npm test
```

What you should see:

- `db:migrate`, for each of the two databases: `0001` to `0009` **skip**, then **apply 0010_order_draft_ids.sql**.
- `db:app-role dev`: "stockroom_app can log in".
- `db:check`: **All 80 checks passed (in every tenant database)** (the same as step 10: the migration adds a column, not a table).
- `npm test`: **162 passed** (13 test files). That is 143 from step 10 plus 19 new. In plain words, the new tests prove:
  - **25 calls at exactly the same moment: exactly 20 get through**, and the other 5 get an error that says how many seconds to wait. This is the "two clerks can't both read the old count" proof.
  - The minute **rolls**: calls older than 60 seconds stop counting.
  - A draft is built over **three separate calls**, quantities of the same product are **added together**, names are corrected to the catalogue's spelling, and `view_draft` shows an **estimated total**. Nothing is saved until `submit_draft`, which adds exactly one order.
  - **A retried submit never posts twice**: the test puts the draft back after it was submitted (as if clearing it had failed), submits again, and gets the same order number with `already_submitted: true`.
  - A wrong product name is refused with a list of the right ones, and the draft is unchanged.
  - The **alarm** clears a draft left unchanged for 24 hours (and keeps a fresh one).
  - **Every** write tool (all 9) is refused while the limit is reached, before it does anything, and reading tools still work. If someone adds a new write tool later and forgets the limit, a test fails.
  - **Tenant isolation:** the same user ID in two companies gets two different objects; Imran never sees, clears or submits Hassan's draft; arguments like `org_id` naming the other company are ignored; Hassan using up his limit never limits Imran.

I ran the whole suite in my own workspace against a local test database: 161 of 162 passed. The one that failed there, `find_products ... dish soap`, is a step 08 search test, and it fails in exactly the same way with your unchanged step 10 code on that test database. It's caused by the older pgvector version I had, not by this step. On your Neon branch (newer pgvector) it passed in step 10, so I expect **162** for you. If it fails for you, copy the **error message only** (not your `.dev.vars`) into this thread.

## 6. Set up the step-11 branch (the live one), Hyperdrive, deploy

This puts the step-11 owner string in this PowerShell window only. **Run every command below in this same window**, because the `$env:` line only lasts for that window:

```powershell
$env:DATABASE_URL = "PASTE-THE-STEP-11-OWNER-CONNECTION-STRING-HERE"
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

- `hyperdrive:create` makes `learn-mcp-step-11` and `learn-mcp-step-11-dedicated-1`, both with caching **off**, and writes their ids into `wrangler.jsonc`.
- `deploy` prints your URL: `https://learn-mcp-step-11.shabana-haider.workers.dev`. In its list of bindings you should now also see **`env.USER_STATE (UserState)`** under Durable Objects. That line is the new desk trays being created.

## 7. Company A: Hassan Wholesale (shared), in Claude

1. In Claude (**Settings**, **Connectors**, **Add custom connector**), add `https://learn-mcp-step-11.shabana-haider.workers.dev/mcp`. Sign up with `aamirhassan@hassan-wholesale.example` (a new sign-in database, so it's a new account).
2. **Turn off your Step 10 connector** in the chat you test in (the tools menu under the message box). Both have tools with the same names.
3. In the same PowerShell window, load its sample data and policies:

```powershell
npm run db:seed aamirhassan@hassan-wholesale.example
npm run embed aamirhassan@hassan-wholesale.example hassan-wholesale
```

`db:seed` should say **10 customers, 13 products and 158 orders**.

## 8. Company B: Indus Retail (dedicated), in ChatGPT

1. Open `https://learn-mcp-step-11.shabana-haider.workers.dev/sign-in`. Click **New here? Create an account**, name `Imran`, email `imran2@indus-retail.example`.
2. In the same PowerShell window, move it to the dedicated tier **before** seeding, then load its data and policies:

```powershell
npm run tenant:dedicated imran2@indus-retail.example
npm run db:seed imran2@indus-retail.example
npm run embed imran2@indus-retail.example indus-retail
Remove-Item Env:DATABASE_URL
```

3. In ChatGPT (**Plugins**, custom MCP server), connect the same `/mcp` URL and sign in as `imran2@indus-retail.example`. Switch off the Step 10 one there too.

## 9. Try it in Claude and ChatGPT

**A. Build a draft over several messages.** Send these **one at a time**, in the same chat (in Claude as Hassan, then in ChatGPT as Imran):

1. "Start a draft order: 10 bags of Basmati Rice 5kg."
2. "Add 4 Cooking Oil 5L to my draft."
3. "Add 2 more Basmati Rice 5kg."
4. "The draft is for Lahore Traders."
5. "Show me my draft." You should see **Basmati Rice 5kg: 12** (10 + 2 added together), **Cooking Oil 5L: 4**, Lahore Traders, and an estimated total.

**B. Prove it survives between chats.** Open a **new chat** and ask "What's in my draft order?". The draft should still be there: it lives in your desk tray, not in the chat. (In ChatGPT, Imran's draft is separate: he should see only his own, never Hassan's.)

**C. Submit it.** "Submit my draft order." The model should show you the draft and ask first; say yes. You get a new order number (SO-...). Then "Show me my draft" should say there is no draft. You can check the order with "Show me today's orders".

**D. Trigger the rate limit.** Some apps run several calls "in parallel" one after another, so give it plenty of calls to pass 20 within a minute:

> For a rate-limit test, call clear_draft 25 times in a row, one after another, as fast as you can, without asking me in between. Then tell me which call numbers succeeded and paste the exact error text of the first one that failed.

You should see about 20 successes and then: *"Rate limit reached: you have made 20 changes in the last minute, and the limit is 20 per person per minute. Nothing was done. Try again in N second(s)..."*. If the model refuses to repeat a call that many times, say it's a test of your own server's rate limit. If it is too slow to make 20 calls inside a minute, that is fine: the unit test already proves the limit with 25 truly simultaneous calls; write in `NOTES.md` how many calls the app made and how fast.

**Screenshots:** save `claude.png` (Claude, as Hassan: the draft built over several messages and submitted, plus the rate-limit error) and `chatgpt.png` (the same in ChatGPT, as Imran) in the step-11 folder. If it doesn't fit in one picture, add `claude-2.png`, `chatgpt-2.png`. Crop out anything private.

## 10. See your Durable Objects in the Cloudflare dashboard

In the Cloudflare dashboard: **Storage & databases**, then **Durable Objects**. You should see the namespace for `learn-mcp-step-11` / `UserState`. Open it to see the objects (one per person who has used a draft or a write tool) and their storage. You can also open **Workers & Pages**, `learn-mcp-step-11`, **Bindings**, and see `USER_STATE`. The dashboard changes often, so the names may differ slightly; write in `NOTES.md` what you found and where.

The object names you see are long IDs, not `org:...:user:...`: Cloudflare turns each name into an ID with a one-way scramble, so even the dashboard doesn't show the company or person.

## 11. Fill in your notes

Open `NOTES.md`. Fill in the lines marked `_( ... )_`: the live URL, your test count and date, what you saw in Claude and ChatGPT and in the dashboard, your practice-question answers, and the three **Reflection** lines in your own words.

## 12. Commit in GitHub Desktop

In the **Changes** list, check that **`.dev.vars`, anything in `.secrets`, and `src/generated` are NOT there**. If any appears, stop and tell me. Then:

1. Commit (for example, "Stockroom Step 11").
2. Tag it `step-11-done`: **History**, right-click the commit, **Create Tag…**.
3. Click **Push origin**.
4. Update your response in the [submission form](https://forms.gle/u1m8F7UjDJxk3J9M6): last step 11, with the step-11 `/mcp` URL.
