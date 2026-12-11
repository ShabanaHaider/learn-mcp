# Step 19 notes

Live server: https://learn-mcp-step-19.shaidera-us.workers.dev/mcp

## What I built

An intent-driven sales dashboard. Three read-only tools, each with its own widget; the model picks the screen from what the user asks:

| Intent (example) | Tool | Widget |
| --- | --- | --- |
| "How did we do last quarter?" | `show_sales_kpis` | KPI cards: revenue, orders, units, average order |
| "Are we growing? Show the trend." | `show_sales_trend` | Monthly line chart |
| "What are our top 5 products?" | `show_top_products` | Ranked list with revenue bars and share of sales |

All three reuse the company-scoped `salesSummary` query, so every widget only shows the caller's own company.

## Setup decisions

- Copied Step 18 into this folder and renamed everything to `learn-mcp-step-19` (own D1 database, KV namespace, queues, Hyperdrive configs and Workflow).
- Dropped the staging environment to keep this step small (production plus local dev only).
- Neon: the project was at the free plan's 10-branch limit. I deleted two unused branches, `step-17-dev` and `step-18-staging`, then created `step-19` (parent `step-18`) and `step-19-dev` (parent `step-19`). I plan to start a new Neon project at Step 20.

## Results

Tested on the live server on 2026-12-11, signed in as the admin of the demo company, with the older Stockroom connectors switched off.

| App | Intent | What the model chose | Screenshot |
| --- | --- | --- | --- |
| Claude | "How did we do last quarter?" | `show_sales_kpis` (KPI cards), and it also added the trend chart and top products to compare with the previous quarter | `claude-2.png` |
| Claude | "show me our top best-selling products this year" | `show_top_products` (ranked list) | `claude.png` |
| Claude | "which products sell best this year" | `get_sales_summary` (the older bar chart with regroup buttons), a different widget again | `claude.png` |
| ChatGPT | "how did we do last quarter?" | `show_sales_kpis` (KPI cards) | `chatgpt.png` |
| ChatGPT | "show me our top best-selling products this year" | `show_top_products` (ranked list) | `chatgpt.png` |

What I noticed:
- The same two questions gave two different widgets in both apps, so the model really does pick the screen from the intent.
- Claude is generous: for "last quarter" it called several tools and showed three widgets, and one KPI card was repeated for the earlier quarter. ChatGPT called one tool per question and then wrote its own text summary below the widget.
- "which products sell best" went to the older `get_sales_summary` bar chart rather than `show_top_products`. Both are reasonable, and the two descriptions overlap a little. Wording the question with "top best-selling products" picks `show_top_products` reliably.
- ChatGPT's own text under a widget sometimes repeats the widget's numbers.
- Tests: `npm test` passed 342 of 342 locally on the `step-19-dev` branch. Typecheck passed.

## Problems I met and how I fixed them

- **Neon branch limit (10 on the free plan).** I deleted two unused branches, `step-17-dev` and `step-18-staging`, then created `step-19` (parent `step-18`) and `step-19-dev`. I plan to start a new Neon project at Step 20.
- **Tests failed with no demo data.** A leftover `$env:DATABASE_URL` in my PowerShell window made the commands use the wrong branch. After removing it and running `npm run db:app-role dev` again, the tests passed. It also changed the live branch's app password, so I re-ran `db:app-role production`.
- **Hyperdrive limit (10 per account).** I deleted the two staging Hyperdrive configurations from Step 18, then `npm run hyperdrive:create` worked.
- **Cron trigger limit (5 per account).** The deploy worked, but the 5-minute events sweeper could not be added, so I turned it off in `wrangler.jsonc` (`"crons": []`). Events are still sent when an order is saved; only the retry safety net is off. Put the cron back after freeing a slot.
- **KV write limit (still a problem).** Claude said "Claude couldn't finish connecting Stockroom Step 19" and earlier "server not responding". The sign-in itself worked, but the first call to `/mcp` failed: `wrangler tail` showed `tenant_unresolved` with `KV put() limit exceeded for the day`. The free Cloudflare plan allows only 1,000 KV writes a day for the whole account, shared by every step I have deployed, and my earlier steps and tests had already used them up. This is the same limit that hit Step 18. The server code was not wrong, but it let a failed cache write break the whole request. I fixed that part: a failed cache write is now ignored (`src/tenant.ts` and `src/settings.ts`), and the server reads the database instead. I redeployed and Claude connected. The limit itself is **not** solved: it resets at 00:00 UTC (5:00 AM my time), reading still works, and if I use up the 1,000 writes again the cache just stays off until the reset. The permanent fixes are the Workers Paid plan, or caching less in KV.
- I dropped the staging environment and the CI workflow in this step to keep it small.

## Reflection

- **What I learned:** the model chooses the screen from the words of the question, so the tool descriptions are what decide which widget appears. Three small tools with clear descriptions gave three different screens in both Claude and ChatGPT, using the same safe, company-scoped data. The three screens are the **Sales KPI cards** (`show_sales_kpis`, for headline numbers such as "how did we do last quarter?"), the **Sales trend chart** (`show_sales_trend`, a monthly line for "are we growing?") and the **Top products ranking** (`show_top_products`, for "what are our best sellers?"). The older **Sales chart** (`get_sales_summary`) is still there for bar charts by customer or category.


- **What was hard and how I got past it:** nothing in the code of this step was hard. The hard part was the free-plan limits, above all the KV daily write limit, which stopped Claude from connecting and is still a problem I have not solved. I found the cause by reading the live log with `wrangler tail`, and I made the server tolerate a failed cache write. The branch, Hyperdrive and cron limits also needed clearing out old resources.

- **What I will learn next on my own:** how to watch my free-plan limits before a deploy (KV writes, Hyperdrive, crons, Neon branches), and how to cache less so the server does not depend on KV writes.
