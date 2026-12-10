# Step 18 notes

**Live /mcp URL (production):** https://learn-mcp-step-18.shaidera-us.workers.dev/mcp
**Staging /mcp URL:** https://learn-mcp-step-18-staging.shaidera-us.workers.dev/mcp

Custom domain: none. I do not own a domain, so the server keeps its free workers.dev address.

## What I built
- Production and staging environments, each with its own database, KV store, queues, Workflow, Durable Object, Hyperdrive connections and secrets.
- A separate `EVENTS_SECRET` for event cursors (the Step 17 carry-over).
- A CI pipeline: tests, deploy to staging, evals, my approval, deploy to production.
- A cross-client test plan (TEST-PLAN.md) and a release checklist (RELEASE.md).

## Choice evals (the release gate)
- 30 prompts check that Claude picks the right tool. A failed prompt blocks the release.
- First cloud run: prompts 10, 15 and 16 picked the wrong tool. I fixed them by clarifying the descriptions of `get_company_playbook`, `view_draft`, `submit_draft`, `get_company_settings` and `generate_sales_report`.
- Second cloud run: prompts 12 and 19 failed. Claude's picks vary a little between runs. For 12, `find_products` (look up the product name first) is a sensible step, so I accepted it as an alternative. For 19, I changed `bulk_import_orders` to say it should be called straight away, because the server asks for confirmation itself.
- One run failed only because my Anthropic credit ran out. I added funds and re-ran the failed job.

## Release proof
- Pipeline run #4, `step-18: fix remaining eval prompts 12 and 19`: test, deploy-staging, evals-staging and deploy-production all green. I approved the production deployment myself on 2026-12-10.
- Run: https://github.com/ShabanaHaider/learn-mcp/actions/runs/48595581704 (the eval results are saved as the `eval-results` artifact).

## A production lesson: the free-plan KV limit
- When I first tried to connect Claude to production, it said "Server not responding". `wrangler tail` showed the real cause: `KV put() limit exceeded for the day`. The free Cloudflare plan allows 1,000 KV writes a day for the whole account, and a day of sign-ins, reconnects and tests used them up. Reads kept working.
- The code was fine. The quota resets at 00:00 UTC (5:00 AM my time). The fix is to wait, avoid repeated reconnecting, or move to the Workers Paid plan.

## Practice rollback
- Done on **staging only** (`--env staging`), on 2026-12-11 at about 1:25 to 1:28 AM (20:25 to 20:28 UTC). It took about 3 minutes.
- Before: staging ran version `bb4bb146-fc5b-4fc5-9f80-579d2feaa802` (the latest push).
- Rolled back to the previous version `3e9599d8-7127-4c57-862a-d9a86b96c145`. Wrangler printed: "Worker Version 3e9599d8... has been deployed to 100% of traffic."
- Rolled forward again to `bb4bb146-fc5b-4fc5-9f80-579d2feaa802`, so staging matches production. Wrangler printed SUCCESS and "Current Version ID: bb4bb146...".
- The rollback changes only the code version. It does not undo data in D1, KV, Neon or the queues. Production was not touched.

## Differences between Claude and ChatGPT
(one line each)

## Project defence video
(link)

## Practice questions
1C,2A,3B,4A,5B,6D,7A,8C,9C,10B Score 6/10

## Reflection
- What I learned: I learned that a push to GitHub tests the code, deploys it to a staging copy, runs a check with Claude, and only deploys to production after I approve it.
- What was hard and how I got past it:the full test run took about 29 minutes, so I couldn't use it to check each fix. I learned to run just the quick evals command, and to reword each tool's description so Claude picks it for the right kind of request
- What I will learn next on my own:


