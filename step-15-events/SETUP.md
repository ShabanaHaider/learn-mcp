# Step 15: setting it up on your computer

All commands are for **PowerShell**. Paste one line at a time. Lines starting with `#` are notes.

> 🔒 **Golden rule:** connection strings, passwords and API tokens go only into Notepad, `.dev.vars` or a PowerShell `$env:` line. Never paste them into a chat, an issue or GitHub.

**What's new, in one picture.** Until now the AI only learned something when it **asked** ("any new orders?"). Step 15 lets the server **tell** apps when something happens. These are **events**, and they use the MCP **Events extension**.

| Accounting picture | Step 15 |
| --- | --- |
| Each new invoice goes in the file **and** a copy goes in the "to post" tray, in one go | `create_order` saves the order **and** an `order.created` event in the **same transaction**. This is called the *transactional outbox*. If the order fails, there is no event. If the order is saved, the event is saved too |
| The post room sends the copies later, so the clerk at the counter never waits | After the order is saved, the event goes on a **queue** (`learn-mcp-step-15-events`). A slow app never makes `create_order` wait |
| If the post room loses a letter, the tray still shows it as unsent, and the next round sends it | A **sweeper** runs every 5 minutes (a *cron*). It sends again any event still marked "not sent" |
| A short note: "Invoice SO-1160, Lahore Traders, PKR 19,900". No address or phone number | `order.created` carries the **order number, date, customer name, total and number of lines**. It never carries the email, the city or anything private |
| "We passed this month's target" is announced **once**, not after every later sale | `sales.threshold_reached` is sent **once** per month and target, by the order that crosses it. The target is the **monthly revenue target** in your company playbook (step 10) |
| Every note has a reference number, so a copy received twice is filed once | Every event has an **event ID**. A receiver that gets it twice ignores the copy. Our own server also remembers what it sent to each subscriber, so it never sends the same event to them twice |

**Three ways an app can receive events** (the extension defines all three; each server picks the ones that suit it):

| Way | How it works | In our server |
| --- | --- | --- |
| **Poll** (`events/poll`) | The app asks "anything new after this bookmark?" (the bookmark is called a *cursor*) | ✅ Offered. It suits our Worker well, because nothing has to be stored per app |
| **Webhook** (`events/subscribe`) | The app gives us an `https` address and a secret, and we POST each event there, with a signature | ✅ Offered. Each person's subscriptions live in their own `UserState` Durable Object (step 11). We check every address ourselves (`https` only, never an address inside a private network) |
| **Push** (`events/stream`) | The app keeps one connection open, and we write events into it | ❌ Not offered. A Worker answers a request and finishes, so it is a poor fit. We answer with the spec's "Unsupported" error, and the app uses poll or webhook instead |
| **Fallback tool** `list_recent_events` | An ordinary tool that lists the same events | ✅ For apps that don't support the extension yet: **Claude and ChatGPT today** (see section 9) |

The two test companies stay the same: **Hassan Wholesale** (shared tier, in Claude) and **Indus Retail** (dedicated tier, in ChatGPT).

## 1. The files are already in place

I put the code into `D:\projects\learn-mcp\step-15-events` (a copy of your step 14, renamed to step 15). The bootcamp's `README.md` there is unchanged. Install the packages and build once:

```powershell
cd D:\projects\learn-mcp\step-15-events
npm install
npm run build
```

The new and changed files, so you know where to look:

| File | What it is |
| --- | --- |
| `src\events.ts` | **New.** The two events and their payloads, writing them into the outbox, the queue consumer that hands them to webhooks, the sweeper, the poll cursor, and the extension's methods (`events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe`, `events/stream`) |
| `src\webhooks.ts` | **New.** The safety checks on a webhook address, the signature (Standard Webhooks), the "prove you want this" handshake, and the POST itself |
| `src\user-state.ts` | Each person's Durable Object also keeps their **webhook subscriptions** and which events it already delivered to each one |
| `src\index.ts` | `create_order` and `submit_draft` now write their events in the same transaction. There is a new tool, `list_recent_events`, a consumer for the events queue, and the 5-minute sweeper (`scheduled`) |
| `db\migrations\0014_events_outbox.sql` | **New.** Two tables: `events_outbox` (the "to post" tray) and `event_subscribers` (who in each company has webhooks). Both have forced row-level security |
| `db\checks\roles.sql` | The role check now covers the two new tables |
| `tests\events.test.ts` | **New.** 23 tests (see section 5) |
| `tests\tenancy\cross-tenant-events.test.ts` | **New.** 6 tenant-isolation tests for events |
| `wrangler.jsonc` | Renamed to step 15, with **new placeholders** for this step's own D1, KV and Hyperdrive. Also the step-15 queue and Workflow names, **two new queues** for events, and the cron trigger |
| `TENANCY.md` | A new row for events |
| `.dev.vars` | Made for you from step 14's, with a **new** `BETTER_AUTH_SECRET`. You only paste one line (section 4) |

As in step 14, `compatibility_date` stays `2026-12-04`, because the Workers runtime that comes with our pinned Wrangler doesn't know later dates yet.

## 2. Neon: make room, then two new branches

Everything happens in your **second** Neon project, `stockroom-steps-13-on` (the one whose base branch is called `production`).

1. **Branches**: find **`step-14-dev`**, open its menu and **Delete** it. (A free project has room for 10 branches. Keep `step-14`, `step-13` and `production`: grading happens after all the steps.)
2. **New branch**: name it `step-15`, parent **`step-14`**. It starts as a copy of step 14's live database, so it already has the tables up to `0013` and the dedicated database `stockroom_dedicated_1`.
3. **New branch**: name it `step-15-dev`, parent **`step-15`**.

Then click **Connect**. Pick the branch, keep the database **neondb** and the role **neondb_owner**, and copy the string that starts with `postgresql://`. Keep two strings in Notepad:

- the **step-15-dev** owner string (for testing on your computer)
- the **step-15** owner string (for the live server)

## 3. A sign-in database (D1), a cache (KV), and four queues

Wrangler on your computer is logged into your **second** Cloudflare account (the `shaidera-us` one). Check with `npx wrangler whoami` if you are not sure.

```powershell
npx wrangler d1 create learn-mcp-step-15-auth
```

If Wrangler asks whether to add it to your config, answer **No**. Open `wrangler.jsonc` in Notepad and replace `PASTE-YOUR-D1-ID-HERE` with the `database_id` it printed.

```powershell
npx wrangler kv namespace create learn-mcp-step-15-cache
```

Answer **No** if asked. In `wrangler.jsonc`, replace `PASTE-YOUR-KV-ID-HERE` with the `id` it prints. Save, then create the sign-in tables:

```powershell
npx wrangler d1 migrations apply learn-mcp-step-15-auth --remote
```

The two import queues from step 12 (with step-15 names), and the **two new events queues**:

```powershell
npx wrangler queues create learn-mcp-step-15-order-imports
npx wrangler queues create learn-mcp-step-15-order-imports-dlq
npx wrangler queues create learn-mcp-step-15-events
npx wrangler queues create learn-mcp-step-15-events-dlq
```

(`-dlq` is the "dead-letter queue": where a message goes after it has failed 5 times, so it is never retried forever.)

**The cron (sweeper) needs nothing from you.** The first deploy creates it from `wrangler.jsonc` (`"triggers": { "crons": ["*/5 * * * *"] }`, which means every 5 minutes).

(Leave the two `PASTE-YOUR-...HYPERDRIVE...` placeholders alone. Section 6 fills them in.)

## 4. Your local secrets file (.dev.vars)

I already made `.dev.vars` for you: a copy of step 14's, with a **new** `BETTER_AUTH_SECRET` and your Workers AI lines kept. Open it:

```powershell
notepad .dev.vars
```

Replace `PASTE-YOUR-STEP-15-DEV-OWNER-CONNECTION-STRING-HERE` with your **step-15-dev** owner string. Save and close.

## 5. Set up the dev branch and run the tests

```powershell
npm run db:migrate
npm run db:app-role dev
npm run db:check
npm test
```

What you should see:

- `db:migrate`: for the shared database, then for the dedicated one, it **skips** `0001` to `0013` (already there, copied from step 14) and **applies** `0014_events_outbox.sql`.
- `db:app-role dev`: "stockroom_app can log in".
- `db:check`: **All 110 checks passed (in every tenant database)**. That is 98 before, plus 12 for the two new tables: in each of the two databases, each new table is checked for forced row-level security, a policy that checks the company, and no TRUNCATE.
- `npm test`: **255 passed** (21 test files). That is 226 from step 14 plus 29 new. As before, red lines such as `Engine was never started` or `WorkflowTimeoutError` are **expected**. They come from report runs the tests stop on purpose. What counts is the last line, `255 passed`.

In plain words, the new tests prove:

- **Webhook safety:** we refuse `http://` addresses, addresses with a password in them, other ports, `localhost`, and private or cloud-internal IPs (`10.x`, `192.168.x`, `169.254.169.254`...). We also refuse a public-looking name that **points to** a private IP. Our signature matches the Standard Webhooks spec's own worked example exactly.
- **The outbox:** `create_order` writes `order.created` in the same transaction, with the name and total but **no email or city**. An order that fails (unknown product) writes **no** event. `sales.threshold_reached` is written **once**, by the order that crosses the target; the next order writes nothing more.
- **Poll:** a fresh start returns nothing and a bookmark (cursor). Each later poll returns only what is new. The `min_total_pkr` filter works. Push (`events/stream`) answers "Unsupported".
- **Webhooks:** a subscription is refused for a bad address, a bad secret, or an endpoint that doesn't answer the handshake. The subscription ID stays the same on a refresh.
- **Duplicate delivery is ignored (checklist item):** the same queue message delivered again sends **no** second POST. Two copies at the same moment send exactly **one**. A failed POST is retried with the **same** `webhook-id`, and only the failed one is sent again.
- **Authority at delivery time:** a subscriber **removed from the company** before the event is handled gets **nothing**, and loses every subscription.
- **The sweeper:** an event whose send failed after the commit is sent again, with the right company.
- **Tenant isolation (checklist item):** A's new order is POSTed to A's subscriber **only**, never to B's (B is on the dedicated tier). A forged message with B's company and A's event ID finds nothing. B's poll and `list_recent_events` never show A's order. A's cursor, used by B, gets **exactly** the error a made-up cursor gets. B can't remove A's subscription.

**What I could check on my side.** Your Neon branches aren't reachable from my workspace, so I ran everything against a local Postgres 16 with pgvector, set up the same way: **255 passed**, `db:check` **110 passed**, the type check is clean, and `wrangler deploy --dry-run` lists `env.EVENTS (learn-mcp-step-15-events) Queue`. I expect the same on your step-15-dev branch. If anything fails, copy the **error message only** (never your `.dev.vars`) into this thread.

## 6. Set up the step-15 branch (the live one), Hyperdrive, deploy

This puts the step-15 owner string in this PowerShell window only. **Run every command below in this same window**, because the `$env:` line only lasts for that window:

```powershell
$env:DATABASE_URL = "PASTE-THE-STEP-15-OWNER-CONNECTION-STRING-HERE"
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

- `hyperdrive:create` makes `learn-mcp-step-15` and `learn-mcp-step-15-dedicated-1`, both with caching **off**, and writes their ids into `wrangler.jsonc`.
- `deploy` prints your URL, `https://learn-mcp-step-15.shaidera-us.workers.dev`. In its list you should see **`env.EVENTS (learn-mcp-step-15-events)  Queue`**, and at the end a line with **`schedule: */5 * * * *`**.

> **Note:** the `BETTER_AUTH_SECRET` also seals the poll cursors. If you ever change it, old cursors stop working, and apps simply start again with a fresh one. That is safe.

## 7. Company A: Hassan Wholesale (shared), in Claude

1. In Claude (**Settings**, **Connectors**, **Add custom connector**), add `https://learn-mcp-step-15.shaidera-us.workers.dev/mcp`. Sign up with `aamirhassan@hassan-wholesale.example`. This is a new sign-in database, so it's a new account, and you are the admin of your company.
2. **Turn off your Step 14 connector** in the chat you test in (the tools menu under the message box). Both have tools with the same names.
3. In the same PowerShell window, load its sample data and policies:

```powershell
npm run db:seed aamirhassan@hassan-wholesale.example
npm run embed aamirhassan@hassan-wholesale.example hassan-wholesale
```

`db:seed` should say **10 customers, 13 products and 158 orders**. (The sample data has no orders in December 2026 yet. That helps with test C below.)

## 8. Company B: Indus Retail (dedicated), in ChatGPT

1. Open `https://learn-mcp-step-15.shaidera-us.workers.dev/sign-in`. Click **New here? Create an account**, name `Imran`, email `imran2@indus-retail.example`.
2. In the same PowerShell window, move it to the dedicated tier **before** seeding, then load its data and policies:

```powershell
npm run tenant:dedicated imran2@indus-retail.example
npm run db:seed imran2@indus-retail.example
npm run embed imran2@indus-retail.example indus-retail
Remove-Item Env:DATABASE_URL
```

3. In ChatGPT (**Plugins**, custom MCP server), connect the same `/mcp` URL and sign in as `imran2@indus-retail.example`. Keep **only the Step 15 app** connected in ChatGPT while you test.

## 9. The test plan: make each event happen, then see it arrive

First, open the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) and write in `NOTES.md` what it says for **Events** in Claude and in ChatGPT today. (The step's README says that as of November 2026 the matrix lists no Events support in Claude yet, and webhook-only support in ChatGPT.) Whatever it says, every test below works, because an app without the extension simply uses `list_recent_events`.

**Optional, to watch it live:** open a **second** PowerShell window, then run:

```powershell
cd D:\projects\learn-mcp\step-15-events
npx wrangler tail
```

Leave it running while you test. You will see one line per event: `event_published` (with `delivered`, `duplicates` and `revoked` counts), `events_listed` when the fallback tool runs, and `webhook_subscribed` or `events_poll` **if** an app uses the extension itself. Press **Ctrl+C** to stop.

**In Claude, as Hassan:**

| # | Send this | What you should see |
| --- | --- | --- |
| A. Nothing yet | "Has anything happened in my company recently?" | `list_recent_events` runs: **no new events** (the outbox is new in step 15) |
| B. order.created | "New order for Lahore Traders: 10 bags of Basmati Rice 5kg." Confirm it in the **order form** | The order is created (SO-...). Then ask "Any new events?": **one `order.created`** event, with the order number, the customer name and **PKR 19,900**. It shows no email or city |
| C. Set a target | "Set our monthly revenue target to 50,000 PKR." | `update_company_playbook` saves it (you are the admin) |
| D. sales.threshold_reached | "New order for Karachi Foods: 20 Cooking Oil 5L." Confirm it in the form | This order is PKR 49,000, so December's total goes from 19,900 to **68,900**, past 50,000. Ask "What happened since you last checked?". You should see the new `order.created` **and** one **`sales.threshold_reached`** for 2026-12 (target 50,000, crossed by this order) |
| E. Event leads to a widget or a task | "Show me this month's sales" (or say yes when Claude offers it) | The event text suggests `get_sales_summary` (the **sales chart** widget) or `generate_sales_report` (the **report task** from step 14). This is the "event, then action" flow |
| F. Only once | Create one more small order, then ask for recent events again | A new `order.created`, but **no second** `sales.threshold_reached` for December |

**In ChatGPT, as Imran:** do B, C, D and E again. Indus Retail has its own database, so its events are its own. **Hassan's orders never appear there.** If `wrangler tail` shows `webhook_subscribed`, ChatGPT used the Events extension itself (webhook delivery). Write down what you saw.

**Optional, the guard rails:** ask Claude "list events after the cursor `c1.made-up`". It should get a clear "that cursor isn't one this server gave you" message.

**Screenshots:** save `claude.png` (Claude, as Hassan, showing the `order.created` and `sales.threshold_reached` events from `list_recent_events`) and `chatgpt.png` (the same in ChatGPT, as Imran) in the step-15 folder. Crop out anything private.

## 10. Look at it in the Cloudflare dashboard

1. **Compute (Workers)**, then **learn-mcp-step-15**, then **Settings**, then **Trigger events** (or **Triggers**): you should see the **cron `*/5 * * * *`**. That is the outbox sweeper.
2. **Storage & databases** (or **Queues**): open `learn-mcp-step-15-events`. You will see messages arriving after each order, and its consumer is `learn-mcp-step-15`.
3. Optional: in the Neon console, open the **step-15** branch, then the **SQL Editor**, and run `SELECT name, data, published_at FROM events_outbox ORDER BY seq;`. This is the "to post" tray. Every row should have a `published_at` a few seconds after it was written.

## 11. Fill in your notes

Open `NOTES.md`. Fill in the lines marked `_( ... )_`: the live URL, your test count and date, the support status from the matrix, what you saw in Claude and ChatGPT and in the dashboard, the subscription trade-off in your own words, your practice-question answers, and the three **Reflection** lines.

## 12. Commit in GitHub Desktop

In the **Changes** list, check that **`.dev.vars`, anything in `.secrets`, and `src/generated` are NOT there**. If any of them appears, stop and tell me. Then:

1. Commit (for example, "Stockroom Step 15").
2. Tag it `step-15-done`: **History**, right-click the commit, **Create Tag…**.
3. Click **Push origin**.
4. Update your response in the [submission form](https://forms.gle/u1m8F7UjDJxk3J9M6): last step 15, with the step-15 `/mcp` URL.
