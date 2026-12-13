# Stockroom Inventory: tenancy decision record

Stockroom Inventory serves many small distributors and retailers (the tenants) from one server. This page says how their data is kept apart, and where that is proved.

## 1. The choice: shared tables with row-level security, for every company

| Option | Used here? | Why |
| --- | --- | --- |
| **Shared tables, row-level security (RLS) forced** | **Yes, for every company** | Cheapest, instant onboarding, one migration run. Every row carries `org_id`; Postgres itself refuses another company's rows. |
| Dedicated database per company (step 7's enterprise tier) | Not in the capstone | No customer of Stockroom Inventory needs it yet. The tenant module keeps one door (`forTenant`), so a tenant router can be added later without touching any tool. |
| Separate deployment per company | No | Many Workers and databases to run for no gain at this size. |

## 2. How every request finds its company

1. The access token is verified (`requireMcpAuth`, then `checkTokenClaims`).
2. `resolveTenant()` (`src/tenant.ts`) takes the company from the token's `https://stockroom.example/org_id` claim, and reads the person's **current** role from the membership table. Not a member any more → 403.
3. Every database call goes through `forTenant(tenant, ...)` (`src/db.ts`): `BEGIN`, `set_config('app.tenant_id', orgId, true)`, the queries, `COMMIT`. The Worker connects as `stockroom_app`, which has no BYPASSRLS, through Hyperdrive with caching off.

No tool, resource or skill takes a company or user ID. Tested in `tests/contract.test.ts`, `tests/security.test.ts` (section 5) and `tests/tenancy/cross-tenant.test.ts` (section 3).

## 3. Every place the server touches company data

| Place | What | How it stays in one company |
| --- | --- | --- |
| The 8 Neon tables | suppliers, products, purchase_orders, purchase_order_lines, stock_movements, company_settings, company_playbooks, audit_log | `org_id` on every row; RLS **forced**, `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`; every key starts with `org_id`; queries also filter `org_id = $1` |
| Purchase-order numbers | `PO-1001`, ... numbered per company | `UNIQUE (org_id, po_no)`; two companies both have a PO-1003, and each acts only on its own (tested) |
| KV cache (settings) | `org:<orgId>:settings` | built only by `tenantKey()`; every key the tests find starts with `org:` |
| UserState Durable Object | each person's purchase-order draft and rate-limit counters | named `org:<orgId>:user:<userId>` by `tenantObjectName()` from the verified token only |
| Skills | `weekly-reorder-review` (shared, no company data) and `company-playbook` (built per request for the caller's company) | the playbook address names no company; `cacheScope: "private"`, `ttlMs: 0` |
| Screens (`ui://`) | four widget pages | hold no data; both companies get the identical page (tested) |
| Logs and traces | `orgId`, `userId`, `requestId` only | no names, notes or arguments (tested in `telemetry.test.ts`) |

## 4. Proof

`tests/tenancy/cross-tenant.test.ts` seeds two companies with the same sample data, gives company B a secret supplier, product and purchase order (PO-7777), then tries every way across from A: guessed names and numbers through every tool, the same PO number in both companies, extra `org_id` arguments, made-up resource and skill addresses, KV keys and Durable Object names, raw SQL with the WHERE removed (and with no company set), switching company, and access after removal and demotion. Every attempt must fail.
