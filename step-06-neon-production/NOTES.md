# Step 06 notes: production data tools on Neon (Hyperdrive, writes and row-level security)

**Live MCP URL:** https://learn-mcp-step-06.shabana-haider.workers.dev/mcp _(check it after deploying)_

## What this step does

- The Worker reaches Neon through **Cloudflare Hyperdrive** (`learn-mcp-step-06`, query caching **off**). The Worker holds no database password any more: Hyperdrive does.
- It connects as **`stockroom_app`**, a least-privilege role made with SQL in migration `0005`. It can read and write business rows, but it can't change the schema, can't `TRUNCATE`, and has no `BYPASSRLS`.
- **Row-level security** is enabled and forced on all five business tables (`categories`, `customers`, `products`, `orders`, `order_items`).
- Every tool runs inside **`forTenant()`** (`src/db.ts`): one transaction per tool call, with the company from the sign-in token set by `set_config('app.tenant_id', $1, true)`.
- Three new tools:
  - `list_orders`: orders newest first, with filters (dates, customer, product) and **cursor pagination**. Each page also says how many orders match and what they are worth in total.
  - `get_sales_summary`: totals by month, product, customer or category, plus the grand total for the period.
  - `create_order`: a new order and its lines, validated, saved **all or nothing** in one transaction. The price on each line is copied from the catalog by the database, never typed by the model.
- Kept from step 05: `describe_schema`, `answer_business_question`, `compare_designs` and `list_company_members` (admins only).

## Neon branches and roles

| Branch | Used for |
| --- | --- |
| `step-05` | Step 05's live server. Not touched by this step. |
| `step-06` | Step 06's live server ("production"), through Hyperdrive. Made from `step-05`. |
| `step-06-dev` | `npm run dev` and `npm test`. Made from `step-06`, so experiments never touch the live data. |

| Role | What it does | Skips row-level security? |
| --- | --- | --- |
| `neondb_owner` (owner) | Runs migrations, the seed script and the role check. Lives only in `.dev.vars` and on my screen, never in the Worker. | Yes (Neon gives it `BYPASSRLS`), which is why the Worker never uses it |
| `stockroom_app` (connector) | The only role the Worker uses, through Hyperdrive. | No |

Why `stockroom_app` was made with SQL and not in the Neon console: roles made in the console are members of `neon_superuser` and can skip row-level security. A role made with `CREATE ROLE` only gets what we grant it. Its password was set by `npm run db:app-role` and saved in `.secrets/` (ignored by Git).

## What pooling changes (Hyperdrive)

Before (step 05), every tool call opened a brand-new connection to Neon: several round trips, and a new login every time. With many users at once, Neon could run out of connections.

Hyperdrive keeps a few warm connections open next to the database and lends one to each request, like a bank keeping a float of cash instead of going to the vault for every customer. The Worker still "connects" for every request, but to Hyperdrive, which is fast.

Because a connection is lent to the next request, which may be another company's, the company must never stay on the connection. That is why `forTenant` uses `set_config(..., true)`: the setting lasts for one transaction and disappears at `COMMIT`.

**Why query caching is off.** Hyperdrive can cache the result of a read query, keyed by the SQL text and its parameters. It does not see which company was set with `set_config`. A query that relies on row-level security alone (no company in its parameters) would have the same cache key for every company, so one company could get another company's cached rows (book lesson 19.9). So caching is off for this database (`--caching-disabled`).

## Row-level security, in plain words

Think of the database as a filing cabinet shared by many companies, with a clerk at the front.

- **`ENABLE ROW LEVEL SECURITY`** hires the clerk. **`FORCE`** means even the cabinet's owner goes through the clerk.
- **`USING (org_id = current_setting('app.tenant_id', true))`**: the clerk only hands you files with your company's name on them, whether you are reading, changing or deleting.
- **`WITH CHECK (...)`**: the clerk refuses to file a new page under another company's name.
- **Failing closed**: if nobody said which company you are (`app.tenant_id` not set), `current_setting(..., true)` is empty, it matches no company, and you get nothing.

Every tool still filters by `org_id = $1` itself (lock 1). Row-level security is lock 2. Each must hold on its own, and the data matrix tests both.

## The gaps row-level security doesn't cover (lesson 19.10), and how each is closed

| Gap | What I did |
| --- | --- |
| Keys that work across companies | `org_id` is in every primary key, unique rule and foreign key (step 05). The data matrix tries to point Sara's order at Hassan's customer and gets a foreign key error. |
| "Not found" answers that differ | `create_order` gives exactly the same message for another company's customer as for one that exists nowhere (tested). |
| Roles that skip RLS | The Worker uses `stockroom_app` only: no superuser, no `BYPASSRLS`, not a member of `neon_superuser`. Checked by `npm run db:check`. |
| `SECURITY DEFINER` functions and views | There are none. `EXECUTE` on new functions is revoked from everyone by default, and the role check fails if the connector can run a `SECURITY DEFINER` function or read a view that isn't `security_invoker` or any materialized view. |
| `TRUNCATE` (RLS doesn't apply to it) | Revoked from both roles. Tested: the connector gets "permission denied". |
| SQL written by the model | The model never sends SQL. Every query is written in `src/sales.ts` or `src/orders.ts`, and every value, including the company, is a parameter. |
| Rows in logs and errors | A database error is logged as `{tool, orgId, code}` only, never the error text (which can quote row values). The model gets a general message. |
| Cached answers | Hyperdrive query caching is off (see above). |

## Tests

`npm test` runs against the `step-06-dev` branch, as the two real roles. All of them pass:

- **The data matrix** (`test/data-matrix.test.ts`, book lesson 19.12), in five groups:
  1. The role check (`db/checks/roles.sql`): nothing can skip row-level security.
  2. The connector role, table by table: no company set sees nothing; Sara (empty company) sees nothing; Hassan sees all his rows and nobody else's; Sara can't insert a row for Hassan in any table, can't change or delete his rows, can't point her order at his customer; nobody can `TRUNCATE`, create a table, or read the migration log.
  3. One pooled connection with Hassan and Sara taking turns 20 times: the company never carries over.
  4. Lock 1 on its own: every query of the server is run **without** row-level security for Sara's empty company and must return nothing.
  5. Every tool as Sara through the real server: nothing of Hassan's, and identical "not found" errors. Hassan still sees all 158 of his orders.
- **The new tools** (`test/orders.test.ts`): paging through all 158 orders in pages of 50 with no repeats or gaps, filters, a damaged cursor, summaries that add up to 3,300,060 PKR, `create_order` refusing bad input and saving nothing, and a good order saved with its lines at today's list price (SO-1159, 6,870 PKR).
- The step 05 tests still pass (sign-in, roles, the ten questions, compare_designs).

## Planted bugs: the data matrix caught all three

| # | Bug I planted | How | Tests failed | What failed | Removed? |
| --- | --- | --- | --- | --- | --- |
| 1 | A query with no company filter | In `src/sales.ts`, the `sales_summary` question's `WHERE o.org_id = $1` became `WHERE $1::text IS NOT NULL` | 1 of 44 | Group 4 ("every answer_business_question query"). Interesting: the tools themselves still answered correctly, because row-level security (lock 2) saved them. Only the lock-1 test noticed. | Yes |
| 2 | A policy that doesn't check writes | On the dev branch: `ALTER POLICY orders_tenant ON orders WITH CHECK (true);` | 2 of 44 | Group 1 (the role check) and group 2 ("can't insert a row for Hassan's company"): Sara could write an order into Hassan's company. | Yes, restored with `WITH CHECK (org_id = current_setting('app.tenant_id', true))` |
| 3 | A query outside `forTenant` | In `src/index.ts`, `list_orders` used `withDb(...)` instead of `forTenant(who, ...)` | 6 of 44 on my first try (I missed the import line, so `list_orders` crashed instead of failing closed, which also broke one of Sara's tests); 5 of 44 with the bug planted as intended | Group 5 ("Hassan still sees all 158 of his orders") and four list_orders tests: with no company set, the database showed nothing. It failed closed, which is safe, but it is still a bug. | Yes |

After removing each bug, `npm test` was back to 44 passed.

## How I confirmed the requests went through Hyperdrive

- `npx wrangler hyperdrive get <id>` shows the origin host is the `step-06` branch, the user is `stockroom_app`, and caching is disabled.
- In the Cloudflare dashboard, **Storage & databases > Postgres & MySQL (Hyperdrive) > learn-mcp-step-06 > Metrics** showed **112 queries, 0 errors**, and **0 cache hits / 0 B cached** (caching is off) after I used the tools in Claude and ChatGPT. 76 of the queries were transactions: one per tool call, each for one company (`forTenant`). Screenshot: `hyperdrive-metrics.png`.
- The Worker's own metrics showed 77 requests and 0 errors, from both claude.ai and chatgpt.com.
- The Worker has no `DATABASE_URL` secret at all (`npx wrangler secret list` shows only `BETTER_AUTH_SECRET`), so the only way it can reach Neon is Hyperdrive.

## Test prompts I used in Claude and ChatGPT

1. "Show me my 5 most recent orders."
2. "Show me the next page."
3. "List Hassan Wholesale's orders in November 2026."
4. "Give me my sales by month for 2026, and my top 5 products."
5. "Create an order for Hassan Wholesale: 3 Basmati Rice 5kg and 2 Green Tea 100g." (I confirmed it when asked.)
6. "Create an order for Quetta Grocers: 1 Gold Bar." (It explained the product doesn't exist and listed the real ones; nothing was saved.)
