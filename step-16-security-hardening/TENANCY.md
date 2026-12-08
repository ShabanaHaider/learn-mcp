# Step 07: tenancy decision record

**Decision.** Stockroom keeps most companies in **shared tables with row-level security** (the "pool" model), and gives an **enterprise tier** a **dedicated Neon database** (the "silo" model), behind one tenant router. One deployment, one codebase, one set of migrations for both.

**Why it matters.** Stockroom is signing many small distributors on a shared plan and one large retailer that insists on its own database and its own sign-in. A single leak between them would end Stockroom's business.

## 1. The three ways to keep tenants' data apart

Book lesson 19.7 and the [Neon multitenancy guide](https://neon.com/docs/guides/multitenancy).

| | Shared schema + RLS ("pool") | Schema per tenant ("bridge") | Database (or Neon project) per tenant ("silo") |
| --- | --- | --- | --- |
| **How it works** | One set of tables. Every row carries `org_id`; the database's row-level security shows each company only its own rows. | One Postgres schema per company (`tenant_a.orders`, `tenant_b.orders`), chosen per request with `search_path`. | Each company has its own database, or its own Neon project with its own compute, storage and region. |
| **Isolation** | Logical. Strong if RLS is forced, the connector can't bypass it, and every key carries the company. One bug in a policy affects everyone. | Better: a missed filter can't reach another schema, but a wrong `search_path` on a pooled connection can. | Strongest. Another company's rows are not even in the database the query reaches. |
| **Cost** | Lowest. One database for thousands of companies. | Low, but catalog bloat grows with every schema. | Highest per tenant. A Neon project per tenant scales to zero when idle, which helps, but each still has its own limits and bill. |
| **Migrations** | Run once. | Run once per schema; drift between schemas is a real risk. | Run once per database; needs a script that runs them everywhere and stops on the first failure. |
| **Noisy neighbours** | One heavy company slows everyone. Handled with per-company limits. | Same as pool (one database, one compute). | None between projects (own compute). Within one shared Neon branch, still some. |
| **Backups and restore** | Restoring one company means restoring rows by `org_id` out of a shared backup. | Easier: dump and restore one schema. | Easiest: restore that database or project alone (Neon branching and point-in-time restore per project). |
| **Compliance and data residency** | Hard to promise "your data is stored separately" or "in the EU". | Partly. | Easy: put the project in the customer's region, give them their own keys and audit. |
| **Onboarding a company** | Instant: a new `org_id`. | A `CREATE SCHEMA` and a migration run. | Create a database or project, migrate, add a Hyperdrive config, register it. |
| **Fits** | Small and medium customers on a standard plan. | Rarely the best choice on Neon: most of the cost of silo without its main benefit. | Enterprise customers who pay for it or must comply. |

## 2. Our choice, per kind of customer

| Kind of customer | Tier | Where its data lives | Why |
| --- | --- | --- | --- |
| Small distributors and retailers (almost all) | **shared** | The shared database (`neondb`), shared tables, RLS forced | Cheapest, instant onboarding, one migration run. Step 6 already proved RLS holds. |
| The large retailer (enterprise) | **dedicated** | Its own database, `stockroom_dedicated_1`, through its own Hyperdrive config (`HYPERDRIVE_DEDICATED_1`) | It asked for its own database. Its rows are never in the same database as anyone else's. |

We skip schema-per-tenant: on Neon it costs most of what a database per tenant costs, without the separate backups, region or compute.

**What "dedicated" means in this bootcamp, honestly.** To keep the bootcamp free, `stockroom_dedicated_1` is a second database **on the same Neon branch**. That gives separate data and a separate connection (the router never mixes them), but not separate compute, region or backups. For a real enterprise customer we would create a **separate Neon project** in their region. Only two things change: the Hyperdrive config's connection string, and the owner connection string the migration script uses. No tool code changes.

**Defence in depth.** The dedicated database gets exactly the same migrations, so row-level security is on there too. If the router ever sent company A to company B's database by mistake, RLS there would still show A nothing (tested, section 6 of the suite).

## 3. How every request finds its tenant

1. Claude or ChatGPT sends an access token. Better Auth's `requireMcpAuth` checks its signature, issuer, audience and expiry.
2. The **company** comes only from the token's `https://stockroom.example/org_id` claim, chosen when the person connected. A person in several companies picks one on `/select-company`; to work in another, they reconnect. No tool switches companies.
3. `resolveTenant()` (`src/tenant.ts`), once per request:
   - checks the **membership table** in D1: still a member? With which role **today**? A removed member or a demoted admin is affected on the very next call, not when the token expires.
   - asks the **tenant directory** (the shared database's `tenants` table, cached in KV for 60 seconds under `org:<orgId>:directory`): which database? No row means shared. A row naming a database the Worker doesn't know is refused (503), never guessed.
   - gives the request a `requestId`.
4. The result, `{ orgId, userId, role, tier, database, clientId, requestId }`, is passed to the MCP server through `authInfo.extra.tenant`. Every tool and resource reads it from there.
5. Every database call goes through `forTenant(tenant, ...)` (`src/db.ts`): the **tenant router** picks the database from `tenant.database` (a fixed list in code), then sets the company for that one transaction (`set_config('app.tenant_id', $1, true)`).

**Membership decides which company's data a call may touch; the role decides what the call may do there.**

## 4. Every place this server touches company data

| Place | What it holds | How it gets the company |
| --- | --- | --- |
| `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order` | Business rows in Neon | `forTenant(tenant, ...)`: the router picks the database, RLS per transaction, plus `org_id = $1` in every query (two locks) |
| `get_company_settings`, `update_company_settings` | `company_settings` in the company's own database, cached in KV | `forTenant(tenant, ...)` and KV key `tenantKey(tenant, "settings")` = `org:<orgId>:settings`. Update is admin only and deletes the cache entry |
| Resource `stockroom://company/settings` | The same settings | The address names **no** company; it always means the caller's. Returned with `cacheScope: "private"` |
| `list_my_companies` | The caller's memberships (D1) | `tenant.userId`; company IDs are never shown |
| `list_company_members`, `invite_member`, `remove_member` | Members and invitations (D1) | `tenant.orgId`; admin only, role checked per request |
| Tenant directory | `tenants` in the shared database, cached in KV | Read as that company (RLS shows only its own row); KV key `org:<orgId>:directory`. The Worker's role can't write it |
| Step 10: skills (`skills/list`, `skills/get`, `resources/read` of `skill://stockroom/...`) | The shared `monthly-sales-review` skill (no company data) and the caller's `company-playbook` skill | Built per request in `src/skills.ts` from the tenant context. The playbook address `skill://stockroom/company-playbook/SKILL.md` names **no** company: it always means the caller's. Every answer has `cacheScope: "private"`, `ttlMs: 0` |
| Step 10: `get_company_playbook`, `update_company_playbook` | `company_playbooks` in the company's own database (migration 0009, forced RLS) | `forTenant(tenant, ...)`; update is admin only, role checked per request. The lines are stored as data and shown to the model inside one quoted block |
| Prompts | None on this server (prompts stay in step 3) | Nothing to cross with (tested) |
| Logs | Errors and events | Every line has `orgId` and `requestId`, never row values |
| Step 11: `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`, and the write rate limit | One `UserState` Durable Object per person per company: their draft order and their write-call times (`src/user-state.ts`) | Named `tenantObjectName(tenant)` = `org:<orgId>:user:<userId>` from the verified token, only through `userState(tenant)`; no tool argument can pick an object. Product and customer names are checked with `forTenant`; `submit_draft` writes the order with `forTenant(..., { write: true })` and the draft's ID (migration 0010, unique per company). Tested in `tests/tenancy/cross-tenant-state.test.ts` |
| Step 12: `bulk_import_orders`, `get_import_status`, and the order-imports queue | `imports` and `import_rows` in the company's own database (migration 0011, forced RLS), and the queue messages | The tool is admin only and puts the verified `TenantEnvelope` `{ orgId, userId, requestId }` on every message; the CSV may not name a company (an `org_id` column is refused). The consumer re-checks the envelope with `resolveEnvelope()` (still a member? still an admin?) right before writing each batch, and stops the import if not. It writes only through `forTenant(...)`, and only to an import that belongs to that company and person. Status shows only the caller's own imports. Tested in `tests/tenancy/cross-tenant-imports.test.ts` and `tests/imports.test.ts` (removed and demoted mid-import) |
| Step 13: `start_sales_report`, `get_report_status`, `approve_report`, and the `SalesReportWorkflow` runs | `sales_reports` in the company's own database (migration 0012, forced RLS), and each Workflow run's saved step results (totals only, never rows) | The tool records the report with `forTenant(...)` and starts a run whose params are the verified `TenantEnvelope` plus the report ID; nothing from the model. Every step re-checks the envelope with `resolveEnvelope()` and reads and writes only through `forTenant(...)`, and only the report that belongs to that company and person. Before publishing, the run re-checks that the approver is still an admin and the asker still a member. Status and approval look the report up in the caller's company first, so another company's report ID gets the same answer as a made-up one, and its run is never touched. `approve_report` is admin only. Tested in `tests/tenancy/cross-tenant-reports.test.ts` and `tests/reports.test.ts` (approver demoted before publish, asker removed) |
| Step 14: MCP tasks (`generate_sales_report` as a task, `tasks/get`, `tasks/update`, `tasks/cancel`) and `cancel_sales_report` | The same `sales_reports` rows (migration 0013 adds the period's label, the order count, the person's answer and who cancelled) and the same Workflow runs | A task ID **is** the report ID: a random UUID nobody can guess. Every `tasks/*` request looks the report up in the caller's company first (`reportStatus(tenant, ...)`, RLS plus `org_id = $1`), so another company's task ID gets exactly the same JSON-RPC error as a made-up one (`-32602 Task not found`), and its run is never touched. Within a company a task belongs to the person who started it (an admin may also see and cancel it); only that person may answer its question. The answer reaches the run as an event, and the run re-checks that the person is **still a member** and that the answer is **theirs** before it reads anything; a person removed while the task waits gets it cancelled (also on the next `tasks/get` by an admin, and after a day with no answer). Cancelling marks the row first, then terminates the run. Tested in `tests/tenancy/cross-tenant-tasks.test.ts` and `tests/tasks.test.ts` (removed while waiting, twice) |
| Step 15: events (`events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe`; `events/stream` answers Unsupported), `list_recent_events`, the events queue and the outbox sweeper | `events_outbox` and `event_subscribers` in the company's own database (migration 0014, forced RLS); each person's webhook subscriptions (address, secret, filters, delivered event IDs) in their own `UserState` Durable Object | Events are written with `forTenant(..., { write: true })` in the same transaction as the order, with the company from the token. Every queue message carries the verified `TenantEnvelope`; the consumer reads the event from **that** company's outbox only (a forged envelope with another company's event ID finds nothing), and its subscribers from that company's `event_subscribers` only, so an event can only reach Durable Objects named `org:<thatOrg>:user:<id>`. Each subscriber's membership is re-checked right before delivery; someone removed loses every subscription and gets nothing. Poll cursors are sealed (AES-GCM) with the company inside: another company's cursor gets exactly the error a made-up one gets. A subscription ID is derived from company, person, address, event and filters, and is never accepted as input. Webhook addresses must be https and public (checked by us, at subscribe time and before every POST). The sweeper runs as `service:outbox-sweeper` and reads each company through `forTenant`. Tested in `tests/tenancy/cross-tenant-events.test.ts` and `tests/events.test.ts` (subscriber removed before delivery) |
| Step 16: security hardening (token double-check, scopes per tool, sealed confirmations, untrusted-text fencing, audit log, read rate limit) | `audit_log` in the company's own database (migration 0015, forced RLS, append-only for the connector role); a confirmation is sealed (HMAC) and carries no data at all except names, IDs and a fingerprint of the arguments | The company and person come from the verified token only. A confirmation is bound to BOTH (the SDK codec's `bind`) and the sealed payload repeats the company, person, tool and a fingerprint of the arguments, all re-checked on the second call, so another company's or person's confirmation is refused. Scope checks use the role read from the database on this very request, so a demotion applies at once. The audit log filters by `org_id` in the query and by row-level security, and the read allowance lives in the person's own `org:<orgId>:user:<userId>` Durable Object. Tested in `tests/security.test.ts` and `tests/tenancy/cross-tenant-security.test.ts` (guessed IDs, injected names, shared caches, borrowed confirmations, stale authority) |
| Later steps: events | Not built yet | Ready: the same `TenantEnvelope`, re-checked with `resolveEnvelope()` before acting |

No tool, resource or prompt takes a company ID or user ID as input (tested: no input property mentions org, tenant, company or user, and extra arguments naming another company are dropped).

## 5. A company's life

| Event | How |
| --- | --- |
| **Create** | A first sign-up creates a personal company, with that person as admin. It starts on the shared tier. |
| **Move to the dedicated tier** | `npm run tenant:dedicated <admin email>` (owner only): migrates the dedicated database, refuses if the company already has data in the shared one, and writes the directory row. Shows within 60 seconds. |
| **Invite** | An admin calls `invite_member`. It returns a link valid for 48 hours. |
| **Join** | The person opens the link and signs in, or signs up, **with the invited email**. Better Auth's own accept-invitation checks both, so the link alone is not enough, and neither is the email. |
| **Work in another company** | Reconnect Stockroom in the app, and pick the company on `/select-company`. A token speaks for one company for its whole life. |
| **Demote** | Change the role in the `member` table. Effective on the next call. |
| **Remove** | An admin calls `remove_member`. The person's next request is refused (403), in every app. Their own personal company is untouched. |
| **Close a company** | Not a tool on purpose: it destroys data. Runbook: export its data, delete its rows (or drop its dedicated database and Hyperdrive config), delete its directory row and KV entries (`org:<orgId>:*`), then delete the organization in D1 (members and invitations go with it). |

## 6. Known limits (said out loud)

- **No email verification.** This bootcamp sends no email, so an account's email isn't proven. That is why an invitation needs the secret link *and* the matching email. A real deployment would turn on email verification.
- **A token keeps its signature until it expires.** We don't revoke it; the per-request membership check makes it useless instead.
- **Caches.** The directory is cached for 60 seconds, so a tier change takes up to a minute. Workers KV is eventually consistent, so a settings change can take up to about a minute to show in other Cloudflare locations.
- **Moving an existing company's data between tiers** isn't automated. The script refuses rather than leave data behind.
- **Per-company single sign-on** (optional prompt 6) is not built in this step.
- **One dedicated slot.** Adding a second enterprise company means adding `HYPERDRIVE_DEDICATED_2` to `db/tenant-databases.json`, `src/db.ts` and `wrangler.jsonc`.

## 7. Test results

`npm test` runs 7 test files. Claude's first run used a local PostgreSQL 16 standing in for Neon. Record your own run on the `step-07-dev` branch below.

| Test file | What it proves | Tests |
| --- | --- | --- |
| `tests/tenancy/cross-tenant.test.ts` | The cross-tenant suite (below) | 22 |
| `tests/companies.test.ts` | Company tools, settings and KV cache, invitations, the company picker, switching by reconnecting, removal | 11 |
| `tests/tenant.test.ts` | `tenantKey`, `tenantObjectName`, the envelope re-check, the router's fixed list, the directory failing closed | 9 |
| `tests/data-matrix.test.ts`, `orders.test.ts`, `sales.test.ts`, `auth.test.ts` | Step 6's checks, unchanged, now through the tenant router | 44 |
| **Total** | | **86 passed** |

**The cross-tenant suite.** Company A (Hassan Wholesale, shared tier) against company B (Indus Retail, dedicated tier). Both have the 158 sample orders. B also has one secret customer and order that exist nowhere else.

| # | Attempt by A (or by a removed or demoted person) | Result |
| --- | --- | --- |
| 1 | Find B's rows in the shared database, or A's rows in B's database | None. Each company still sees all of its own orders. |
| 2 | Find B's secret customer by name, email or order number through `list_orders`, `get_sales_summary` and `answer_business_question`; order for B's customer | Nothing found. The "not found" message is identical to one for a customer that exists nowhere. |
| 3 | Pass `org_id`, `orgId`, `company` or `user_id` naming B | Dropped. A gets its own data. No tool's input mentions a company or user. |
| 4 | Read `stockroom://company/<B>/settings` and other made-up URIs | Refused. The real URI gives each caller its own settings, marked private. |
| 5 | See B's settings via KV | Separate keys (`org:<A>:settings`, `org:<B>:settings`). Every KV key starts with a company. |
| 6 | Query with no `WHERE` clause, in A's database and in B's database (router mistake) | RLS shows A only A's rows, and nothing at all in B's database. The role check passes in both databases. |
| 7 | Make B's company active, as A's admin | Better Auth refuses. A's next connection is still for A. |
| 8 | A member B removed keeps using their token; a demoted admin changes settings | 403 on the next call; refused with nothing changed. |
| 9 | Insert, change or delete a tenant directory entry (move a company to another database) | Permission denied (42501). Each company sees only its own entry. |

**Planted bugs (the suite catches them).**

| Bug planted | Tests that failed |
| --- | --- |
| The router always uses the shared database (`forTenant` ignores `tenant.database`) | 3 (B's orders, B's settings, a removed member's access) |
| The per-request membership check is removed (role always admin, from the token alone) | 6 (removal and demotion tests in three files) |

**My run on Neon (`step-07-dev`):** **86 passed** (7 test files), 2026-12-02.

**Live check on the `step-07` branch (2026-12-02).** The same query, `SELECT org_id, count(*) FROM orders GROUP BY org_id;`, on each database (screenshots `neon-shared.png` and `neon-dedicated.png`):

| Database | Companies with orders | Hassan Wholesale | Indus Retail |
| --- | --- | --- | --- |
| `neondb` (shared) | `org_demo`, Hassan Wholesale, two old step 06 companies | 158 orders | not there |
| `stockroom_dedicated_1` (dedicated) | `org_demo`, Indus Retail | not there | 159 orders (including SO-1159) |

Cloudflare's Hyperdrive metrics agree: `learn-mcp-step-07` (database `neondb`) served my Claude prompts as Hassan, and `learn-mcp-step-07-dedicated-1` (database `stockroom_dedicated_1`) served my ChatGPT prompts as Imran. Both have query caching off.
