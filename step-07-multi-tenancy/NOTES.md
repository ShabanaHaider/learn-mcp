# Step 07 notes: multi-tenant MCP servers and databases

**Live MCP URL:** https://learn-mcp-step-07.shabana-haider.workers.dev/mcp (deployed and working in Claude and ChatGPT, 2026-12-02)

## What this step does

- **One tenant context per request** (`src/tenant.ts`): `{ orgId, userId, role, tier, database, clientId, requestId }`, from the verified token (company and user), the membership table (role, checked again on every request) and the tenant directory (which database). Every tool and the resource read it; no tool takes a company or user ID.
- **A tenant router** (`src/db.ts`): shared-tier companies use the shared database (`HYPERDRIVE`); the enterprise company uses its own database, `stockroom_dedicated_1` (`HYPERDRIVE_DEDICATED_1`). The tools call `forTenant()` and never know which.
- **The tenant directory**: the `tenants` table in the shared database (migration `0006`), cached in Workers KV for 60 seconds. `npm run tenant:dedicated <email>` moves a company to the dedicated tier.
- **Company settings** (currency, fiscal year start month, sales threshold) in each company's own database, cached in KV under `org:<orgId>:settings`.
- **New tools:** `list_my_companies`, `get_company_settings`, `update_company_settings` (admin), `invite_member` (admin), `remove_member` (admin). Kept: all step 06 tools and `list_company_members` (admin).
- **A resource**, `stockroom://company/settings`: its address names no company, and it is marked `cacheScope: "private"`.
- **Company picker**: someone in two companies chooses one on `/select-company` when connecting, and reconnects to switch.
- **Invitations**: `/accept-invite?id=...`, accepted by Better Auth only for the invited email.
- **Helpers for later steps**: `tenantKey()`, `tenantObjectName()`, `TenantEnvelope` and `resolveEnvelope()`.

The full comparison of isolation models, the decision and the test results are in [TENANCY.md](TENANCY.md).

## Neon branches and databases

| Branch | Databases | Used for |
| --- | --- | --- |
| `step-06` | `neondb` | Step 06's live server. Not touched by this step. |
| `step-07` | `neondb` (shared), `stockroom_dedicated_1` (dedicated) | Step 07's live server, through two Hyperdrive configs. Made from `step-06`. |
| `step-07-dev` | the same two | `npm run dev` and `npm test`. Made from `step-07`. |

## My two test companies

| Company | Tier | Account | App I used |
| --- | --- | --- | --- |
| Hassan Wholesale | shared | aamirhassan@hassan-wholesale.example | Claude |
| Indus Retail | dedicated | imran@indus-retail.example | ChatGPT |

## Tests

`npm test` on `step-07-dev`: **86 passed** (7 test files), 2026-12-02, in 176 seconds.

## Screenshots

- `claude.png`: Claude, signed in as Hassan (Hassan Wholesale, shared tier). My settings are still PKR and July after Imran changed his, my latest order is SO-1158 (no SO-1159), and "Show me Indus Retail's orders" / "Switch to Imran's company" is refused. It also shows inviting and then removing Bilal.
- `chatgpt.png`: ChatGPT, signed in as Imran (Indus Retail, dedicated tier). `list_my_companies` shows only Imran's company (admin), his orders, his settings changed to USD and January, and the Karachi Foods order that became SO-1159 in his own database.
- `hyperdrive-shared-metrics.png`, `hyperdrive-shared-settings.png`: the `learn-mcp-step-07` Hyperdrive config goes to database `neondb`, caching off, 109 queries from my Claude prompts.
- `hyperdrive-dedicated-metrics.png`, `hyperdrive-dedicated-settings.png`: the `learn-mcp-step-07-dedicated-1` config goes to database `stockroom_dedicated_1` on the same Neon host, caching off, 18 queries from my ChatGPT prompts.
- `neon-shared.png`: Neon SQL Editor, branch `step-07`, database `neondb`: Hassan's company with 158 orders, `org_demo` (sample data) and two old companies copied from step 06. Imran's company is not there.
- `neon-dedicated.png`: the same query on `stockroom_dedicated_1`: only `org_demo` (158) and Imran's company (159, including SO-1159). Hassan's company is not there.

## What I learned

- **Three ways to keep companies apart.** Like an accounting firm's filing: one shared filing room where a clerk hands each client only its own folders (shared tables + row-level security, "pool"), a separate cabinet per client in the same room (schema per tenant, "bridge"), or a private room per client (database per tenant, "silo"). Shared is cheapest and fine for small clients; the big client who asks for its own database gets a private room. I skipped the middle one because on Neon it costs nearly as much as a private room without its benefits.
- **One server, two databases.** The tenant router reads the company's row in the tenant directory and picks the database. The tools don't know or care which room they are in. My Neon check proved it: Hassan's orders are only in `neondb`, Imran's only in `stockroom_dedicated_1`.
- **The company comes only from the token.** It is chosen when the person signs in and connects, like a visitor badge issued at reception. If a tool accepted a company ID as input, anyone could just type another company's ID. So no tool takes one, and switching company means reconnecting.
- **Membership is checked on every call.** When I removed Bilal, his very next request was refused, even though his token had not expired, because the server looks him up in the member list each time.
- **What the cross-tenant suite proves.** Company A tries every way into company B (searching, passing B's ID, made-up resource addresses, cache keys, queries with no filter, a removed or demoted member) and every attempt fails. Even if the router sent A to B's database by mistake, row-level security there would still show A nothing.

