# Step 12 notes: Background work with Queues

**Live MCP URL:** https://learn-mcp-step-12.shabana-haider.workers.dev/mcp (deployed and working in Claude and ChatGPT, 6 Dec 2026)

## What this step does

New Stockroom customers arrive with years of orders in a CSV file. One tool call can't save thousands of orders: it would run out of time and leave a half-finished import. So the import now runs in the background through **Cloudflare Queues**, inside the same Worker that serves `/mcp`.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `bulk_import_orders` (admins only) | Checks the CSV header (`order_date,customer,product,quantity`, any order) and the limits (2,000 rows, 200,000 characters), records the import in `imports`, splits the rows into batches of 50 and sends each batch to the `learn-mcp-step-12-order-imports` queue, wrapped in the tenant envelope. Answers at once with an import ID | write, not destructive, not idempotent (a second call is a second import) |
| `get_import_status` | Rows imported, rows failed (row number as a spreadsheet shows it, reason, what to fix), rows still waiting, finished or not. Shows the first 10 failures and a count per reason, so the answer stays small. Without an ID, lists the person's 5 latest imports | read-only |

- **Producer and consumer.** The tool is the producer. The Worker's `queue()` handler (`src/index.ts`) is the consumer: Cloudflare hands it up to 5 messages at a time (`max_batch_size: 5`, or whatever arrived within `max_batch_timeout: 5` seconds), with at most 2 consumers running at once (`max_concurrency: 2`), so a big import can't flood Neon.
- **Idempotent consumer.** Delivery is at least once. Each row's outcome is saved in `import_rows`, keyed by (company, import, row number), in the same transaction as its order. A re-delivered batch skips rows that already have a line, and the batch locks its import row (`FOR UPDATE`) so two copies of the same batch take turns. Tested both one after the other and at the same moment.
- **What retries and what doesn't.** A bad row (unknown customer or product, bad date, bad quantity, wrong number of values) is never retried: it is recorded as failed with a reason. A refused import (person removed or demoted) is never retried. An unreadable message is acked and logged. Only database or network errors are retried, after 10, 20 and 40 seconds; the transaction rolled back, so nothing half-done is left.
- **Dead-letter queue.** After 3 retries, a message moves to `learn-mcp-step-12-order-imports-dlq`. Its consumer marks that batch's unfinished rows failed (`kept_failing`), so the import still finishes instead of waiting forever. (On the free plan an unread message expires after 24 hours.)
- **Prices** always come from the catalogue, copied by the database, never from the file.
- Migration `0011_order_imports.sql` adds `imports` and `import_rows` with forced row-level security. The connector may insert outcomes but never change or delete them.

## Tenant isolation and authority at run time

- Every message carries the tenant envelope `{ orgId, userId, requestId }` from the verified request, never anything from the file. A CSV with an `org_id` (or any unknown) column is refused before anything is queued; an `org_id` argument to the tool is ignored.
- Before each batch, the consumer calls `resolveEnvelope()`: the person must **still** be a member, and **still** an admin (checked in D1 right then). If not, the import is marked `refused` with the reason and the remaining batches are skipped, not retried.
- It writes only through `forTenant(...)` (the tenant router and row-level security), and only to an import that belongs to that company **and** that person.
- `get_import_status` shows only the caller's own imports. Another company's (or person's) import ID gets exactly the same answer as a made-up one.
- Logs carry the company, request ID, import ID and counts, never row values.
- Tests: `tests/tenancy/cross-tenant-imports.test.ts` (7) and `tests/imports.test.ts` section 3 (removed mid-import, demoted mid-import).

## Tests

Expected: **186** (162 from step 11 + 17 in `tests/imports.test.ts` + 7 in `tests/tenancy/cross-tenant-imports.test.ts`). `npm run db:check`: **92 checks**.

`npm test`: _(add: N passed (15 test files))_, 6 Dec 2026, against the step-12-dev branch. `npm run db:check`: _(add: All N checks passed)_, 6 Dec 2026.

## What I saw in Claude and ChatGPT

_(add: the import started with `samples/orders-sample.csv`, its import ID answer, and the status: 9 imported, 5 failed with which reasons. In Claude as Hassan, in ChatGPT as Imran. Anything surprising, such as whether the model asked before importing, or how many times it checked the status.)_

## The queues in the Cloudflare dashboard

_(add: where you found the queues, what the metrics showed after your imports, and that the dead-letter queue was empty)_

Both queues are there; the in-tray handled my imports and its backlog is 0; the dead-letter queue is empty

## Queue or Workflow?

A queue suits this import because the work splits into many **independent** pieces (each batch of rows can be written in any order, by any consumer), with retries per piece. A Workflow (step 13) would suit **one** job with ordered steps, waits and a status of its own, such as "import, then wait for a manager's approval, then email the customer".

## Looking ahead: file uploads

Today the CSV travels as text inside the tool call, so it passes through the model's context; that is why the limits are small (2,000 rows, 200,000 characters). With MCP's experimental File Uploads extension, `bulk_import_orders` would change like this: the tool would hand the client an upload target (a pre-signed URL to Cloudflare R2, under a key such as `org:<orgId>:imports:<importId>.csv`, built with `tenantKey()` from the verified company), the client would send the file there directly over HTTPS (the bytes never pass through the model), and the queue messages would carry the R2 key and a row range instead of the rows themselves. The consumer would read its rows from R2, with the same envelope check, so the size limit could grow to whole years of orders.

## Practice questions

1B,2D,3A,4C,5A,6D,7B,8C,9D,10A  Score: 7/10

## Reflection

- **What I learned:** i have learned the concept of bulk loading and getting one id for each import. I have learned that the total orders are split into messages/bundle and each message/bundle consist of 50 orders. in case of total 120 orders then the total messages/bundles becomes (50+50+20).
- **What was hard, and how I got past it:** The concept of queue is hard and in this case we have two types of imports in a queue , one is normal queue which is functioning smoothly and in which the clerk marks every voucher on a batch sheet and the other type is dead letter queue, This concept need re-visiting for me
- **What I will learn next on my own:** practice the exercise in my some other project
