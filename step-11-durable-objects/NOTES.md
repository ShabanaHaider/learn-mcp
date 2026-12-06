# Step 11 notes: Per-user state with Durable Objects

**Live MCP URL:** https://learn-mcp-step-11.shabana-haider.workers.dev/mcp (deployed and working in Claude, 5 Dec 2026)

## What this step does

Stockroom's reps build an order over several messages, and one customer's script once hammered the write tools. Stockroom wants a draft order that survives between messages and an exact per-user rate limit. Both now live in a Cloudflare **Durable Object**, `UserState` (`src/user-state.ts`), one per signed-in person per company, bound in the same Worker that serves `/mcp`.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `add_to_draft` | Adds products (quantities of the same product add up) and/or sets the customer. Names are checked against the company's catalogue in Neon first and stored in the catalogue's spelling | write, not destructive, not idempotent |
| `view_draft` | Shows the draft with an estimate at today's list prices, when it was last changed and when it will expire | read-only |
| `clear_draft` | Throws the draft away (no saved order is touched) | write, destructive, idempotent |
| `submit_draft` | Locks the draft, writes the order to Neon with the existing `create_order` checks, and clears the draft **only after** the order is saved | write, not destructive, idempotent (see below) |

- **Rate limit.** At most **20 write-tool calls per person per rolling minute**, checked at the start of every write tool (all 9 tools with `readOnlyHint: false`), before anything else runs. Reading tools are not limited. When the limit is reached, the tool returns a recoverable error that says how many calls were made, the limit, how many seconds to wait (and the time in UTC), that retrying sooner fails the same way, and not to retry in a loop.
- **Why it's exact.** All calls for one object name go to one object, which handles them one at a time. The object's methods are synchronous (no `await` between reading the count and writing it), using the SQLite-backed storage's synchronous `ctx.storage.kv` API, so two calls arriving together can't both read the old count. Workers KV couldn't do this (it can be a minute out of date), and Cloudflare's rate-limiting binding counts approximately and per location.
- **Alarm.** Every change sets the object's single alarm for 24 hours after the draft's last change (or, with no draft, for when the last write leaves the one-minute window). When the alarm fires it clears a stale draft, drops old write times, and if nothing is left it empties the object's storage with `deleteAll()`. When no requests arrive, Cloudflare lets the object sleep (it is evicted from memory); its storage stays, and the alarm still wakes it.
- **Idempotent submit.** Each draft has a random `draftId`. Migration `0010_order_draft_ids.sql` adds `orders.source_draft_id` with a unique index on `(org_id, source_draft_id)`. `submitDraftOrder` takes the same per-company lock as `create_order`, looks for an order from that draft, and returns it (`already_submitted: true`) instead of creating a second one. So if the network fails after the order is saved but before the draft is cleared, the retry is safe (practice question 6).
- **Submit lock.** While `submit_draft` is posting, the draft is locked for up to 60 seconds, so `add_to_draft` or `clear_draft` can't change it halfway. If the order can't be saved (a product removed from the catalogue, the database down), the lock is released and the draft is kept so it can be fixed.
- **Stateless handler, stateful objects.** `/mcp` still uses `createMcpHandler` and builds a fresh server per request. The Durable Object is application state behind the verified user, not an MCP session: the old `McpAgent` pattern kept one Durable Object per MCP connection, which the 2026-07-28 spec (no protocol sessions) no longer has.

## Tenant isolation

- Every object is named by `tenantObjectName(tenant)` = `org:<orgId>:user:<userId>`, from the verified token (step 07's tenant context), and reached only through `userState(tenant)`. No tool takes a company, user or object name; extra arguments such as `org_id` are dropped.
- The same user ID in two companies gets two different objects (tested), so a person who belongs to two companies has a separate draft and a separate limit in each.
- Names are checked by the tenant helper: an ID containing `:` is refused, so no ID can pretend to be another company's prefix.
- The draft only ever holds names checked against the caller's own company (`forTenant`), and the order is written with `forTenant(..., { write: true })`, under row-level security as before.
- Logs carry the company, user and request ID, never product or customer names (the alarm logs only the object's ID).
- `tests/tenancy/cross-tenant-state.test.ts` (5 tests): different objects per company for the same user ID; unsafe names refused; Imran never sees, clears or submits Hassan's draft; arguments naming the other company are ignored; Hassan using up his limit never limits Imran.

## Tests

Expected: **162** (143 from step 10 + 14 in `tests/user-state.test.ts` + 5 in `tests/tenancy/cross-tenant-state.test.ts`).

`npm test`: **162 passed (13 test files)** on my own computer, 5 Dec 2026, against the step-11-dev branch. `npm run db:check`: **All 80 checks passed** (in every tenant database), 5 Dec 2026.

What the new tests prove: 25 truly simultaneous calls give exactly 20 allowed and 5 refused with a retry time; the window rolls after 60 seconds; quantities add up; the draft locks during submit; an incomplete draft can't be submitted; the alarm clears a 25-hour-old draft and keeps a fresh one; a draft built over three `/mcp` calls is submitted as exactly one order; a retried submit returns the same order; a wrong product name is refused with the valid names; the draft tools' annotations; every write tool is rate limited (and a new write tool without the limit makes a test fail); reading still works while limited.

## What I saw in Claude and ChatGPT

**Claude (as Hassan, aamirhassan@hassan-wholesale.example, Hassan Wholesale):**

- Draft over several messages (`claude0.png`): "Start a draft order: 10 bags of Basmati Rice 5kg", then "Add 4 Cooking Oil 5L", then "Add 2 more Basmati Rice 5kg" (the rice became 12: quantities are added together), then "The draft is for Lahore Traders". Each answer showed the draft with today's list prices (rice 1,990, oil 2,450 PKR) and an estimated total of 33,680 PKR, said no order had been placed, and gave the time the draft would be cleared automatically (7:16 PM on 6 Dec, 24 hours after the last change).
- New chat, draft still there (`claude.png`): **yes**. In a separate chat, "What's in my draft order?" showed the same draft for Lahore Traders (12 rice, 4 oil, 33,680 PKR), because the draft lives in my UserState Durable Object, not in the chat.
- Submit (`claude.png`): "Submit my draft order". Claude first viewed the draft to check it was the one I had just seen, then submitted it as **order SO-1159**, dated 5 Dec 2026, for Lahore Traders (Lahore), total **33,680 PKR**, the same as the estimate. "Show me my draft" then said the draft was empty. Because I gave a direct instruction to submit a draft I had just checked, Claude did not ask a second time.
- Rate limit: first try, Claude made the 25 calls one at a time with a progress update every 5, so they took about 2 minutes and none was refused (the limit counts only the last 60 seconds; `claude_ratelimit_test.png`). Second try, "all at once, in parallel, no progress updates": calls 1 to 20 succeeded and 21 to 25 were refused with "Rate limit reached: you have made 20 changes in the last minute, and the limit is 20 per person per minute. Nothing was done. Try again in 48 second(s), at 15:35:57 UTC; ..." (`claude-ratelimit-test2.png`). Every write call counts, even one that changes nothing, which is what stops a runaway script.

**ChatGPT (as Imran, imran2@indus-retail.example, Indus Retail):**

- Draft over several messages (`chatgpt01.png`): "Start a draft order: 10 bags of Basmati Rice 5kg", "Add 4 Cooking Oil 5L to my draft", "Add 2 more Basmati Rice 5kg" (rice became 12), then the customer Lahore Traders. "Show me my draft" gave 12 rice and 4 oil, estimated total 33,680 PKR, not yet submitted.
- New chat, draft still there, then submit (`chatgpt.png`, also saved as `chatgpt02.png`): "What's in my draft order?" showed the same draft, ChatGPT asked "Would you like me to submit this order for Lahore Traders?", I said yes, and it became **order SO-1159**, dated 6 Dec 2026, total **33,680 PKR**. "Show me my draft" then said the draft was empty. Indus Retail has its own dedicated database with its own order numbers, so this SO-1159 is a different order from Hassan Wholesale's SO-1159.
- Why ChatGPT failed for a day (and in step 10): ChatGPT signed in fine and asked for `tools/list`, and the server answered in 47 ms, but ChatGPT showed "No tools available". I found it by adding log lines with the MCP method and time of each request (`mcp_request` / `mcp_response`, seen with `npx wrangler tail`). The cause was one tool schema from step 10: `update_company_playbook` checked lines with the regex `` ^[^\p{Cc}`]+$ ``. JavaScript understands `\p{Cc}`, but many other regex engines don't (Python's `re` rejects it as a "bad escape"), and ChatGPT appears to have thrown away the whole tool list because of it. I changed it to the same characters spelled out, `` ^[^\u0000-\u001F\u007F-\u009F`]+$ `` (`src/playbook.ts`), redeployed, refreshed the app in ChatGPT, and the tools appeared. Lesson: a tool's JSON Schema is read by every client, so use only plain, portable regex features in patterns.

### Why Step 11 was submitted late: the ChatGPT tool list problem (5 to 6 Dec 2026)

Step 11 worked in Claude on 5 Dec 2026, but ChatGPT would not use it for about a day. Step 10 had the same hidden problem.

**What happened, in order:**
1. **5 Dec:** adding the Step 11 server in ChatGPT failed again and again with "We couldn't confirm the connection" (`chatgpt-connect-error.png`). Even my already-working Step 10 server failed when I added it again. I removed old apps (steps 03 to 10) and recreated Step 11 several times, with no success.
2. **6 Dec, morning:** ChatGPT finally connected as Imran, but the app page said "No tools available for this app", and every chat said the Step 11 tools could not be reached.
3. **Checking the server:** the sign-in pages and discovery documents were all correct, and Claude worked with the same server, so the server itself was up.
4. **Finding the cause:** I added two log lines to `src/index.ts` (`mcp_request` and `mcp_response`, showing each request's MCP method and time) and watched them with `npx wrangler tail` while refreshing the app in ChatGPT. The log showed ChatGPT signing in as Imran and asking for `tools/list`, and my server answering in 47 ms. So ChatGPT received the tools and threw them away.
5. **The cause:** each tool sends a JSON Schema describing what it accepts. In `update_company_playbook` (added in step 10), the rule "a line can't contain line breaks or tabs" used the regex shorthand `\p{Cc}` ("any control character"). Claude's checker understands this shorthand, so Claude accepted the tools. ChatGPT's checker apparently doesn't (Python's regex engine, for example, rejects it as a "bad escape"), and ChatGPT dropped the whole tool list, not just that one tool.
6. **The fix:** I wrote the same rule with plain character ranges every checker understands (`src/playbook.ts`), ran the tests, redeployed and refreshed the app. The tools appeared in ChatGPT straight away, and the full draft flow worked (`chatgpt01.png`, `chatgpt.png`).

**Lesson:** Claude and ChatGPT read a tool list with different rule books. Keep patterns in tool schemas simple and standard, and when a client shows "no tools", log each request's MCP method to see exactly where it stops.

**Cloudflare dashboard:** Cloudflare dashboard → Storage & databases → Durable Objects: the UserState namespace for learn-mcp-step-11 showed 1 object (my user). The object names are long IDs, not org:…:user:…, so the dashboard doesn't reveal the company or person.

**Screenshots:** `claude0.png` (draft built over four messages), `claude.png` (draft still there in a new chat, then submitted as SO-1159), `claude_ratelimit_test.png` (slow run, no limit hit), `claude-ratelimit-test2.png` (limit hit at call 21), `chatgpt01.png` (ChatGPT draft built over several messages), `chatgpt.png` / `chatgpt02.png` (draft in a new chat, submitted as SO-1159, then empty), `chatgpt-connect-error.png` (the earlier connection error).

## When a Durable Object is the wrong choice

- **Business records** (orders, customers): Neon. They are queried across users, under row-level security, and are the source of truth. The draft is not an order until `submit_draft`.
- **Data that can be a minute stale and is read a lot** (company settings, the tenant directory): Workers KV.
- **Long or slow work** inside the object: one object handles one call at a time, so a slow call delays every other call for that person (practice question 8). Slow work belongs in Queues or Workflows (steps 12 and 13).
- **A simple, approximate limit** (for example, per IP address against abuse): Cloudflare's rate-limiting binding is cheaper and simpler.

## Practice questions

Practice: 1 A, 2 B, 3 B, 4 C, 5 B, 6 D, 7 C, 8 A, 9 C, 10 D  Score:  7 / 10 

## Reflection

- **What I learned:** I learned the concept of durable object , concept of tray and a concept of rate limit. I also learned that the server writes the label on the tray from you login rather than what you type in. Stockroom wants two things that need a memory 1-draft order 2-An exact rate limit
- **What was hard and how I got past it:** the concept of rate limit is somehow technical 
- **What I will learn next on my own:** practicing the concept of draft order in some other project
