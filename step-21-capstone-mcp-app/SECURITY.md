# Stockroom Inventory: security file

This is the document a customer's security team asks for. It says **what we protect, who might attack it, how, what we did about each risk, and which test proves it**. Every test named here is in this folder and passes (`npm test`).

**How to read it, if you are an accountant.** Think of the server as a small firm's books:

| In the firm | In the server |
| --- | --- |
| The **ledgers** (what we protect) | each company's suppliers, products, stock movements and purchase orders in Neon, the sign-in records, the secrets |
| **Who may touch the ledgers** | people signed in through Claude or ChatGPT, always for **one** company, as a manager or as staff |
| The **internal controls manual** | `src/security.ts` (every tool's rule in one table) |
| **Segregation of duties** | staff raise and receive purchase orders; only a manager approves or cancels them |
| A **second signature** on big decisions | typed confirmations for the four dangerous tools (`src/confirm.ts`) |
| The **stock ledger** nobody can rub out | `stock_movements`: stock on hand is the sum of its rows, and the server can add rows but never change or delete one |
| A **ledger of activity** | the audit log (`audit_log`), append-only too |
| The **auditor's month-end checklist** | `npm run security:check` and `npm run db:check` |

## 1. What we protect (the assets)

1. **Each company's inventory data** in Neon: suppliers (and their terms), products and costs, stock movements, purchase orders, settings and playbook.
2. **Each company's membership and roles** (manager or staff), kept in the sign-in database (D1).
3. **The server's secrets**: `BETTER_AUTH_SECRET`, `CONFIRM_SECRET`, the Neon owner and connector passwords.
4. **The company's money and good name**: a purchase order approved without authority, stock that doesn't match the shelf, a removed colleague, a run-up Cloudflare or Neon bill.

## 2. Who might attack, and from where

| Attacker | What they have | Entry points they can use |
| --- | --- | --- |
| **A stranger** | nothing | `/mcp` with no token or a made-up one; the sign-in pages |
| **A signed-in person in another company** | a real token for **their** company | every tool, with guessed purchase-order numbers, supplier and product names; a borrowed confirmation |
| **A staff member** | a real token, role staff (`member`) | manager tools: approve, cancel, add supplier or product, settings, playbook, members |
| **A stolen token** | one person's token for up to an hour | every tool that person may use; scraping reads |
| **Someone who writes text the AI will read** | a supplier's terms, a purchase-order note, a display name | the AI's own reasoning (prompt injection) |
| **An app or model that makes a mistake** | the person's full rights | any dangerous tool, called by accident |
| **Someone who finds a leaked secret** | a file in GitHub, a log line | everything the secret opens |

## 3. The risks, ranked, and what we did

Rank = how bad × how likely. **A** "customer-losing", **B** "serious", **C** "smaller damage".

| # | Rank | Risk | Fix (where) | The test that proves it |
| --- | --- | --- | --- | --- |
| R1 | A | **One company reads or changes another's data** (guessed PO numbers, borrowed names) | The company comes only from the verified token; no tool takes a company or person ID; row-level security forced on all 8 tables; one place sets the company per transaction (`src/db.ts`) | `tests/tenancy/cross-tenant.test.ts` (sections 1 to 6: B's secret supplier, product and PO-7777 are invisible to A; the same PO number in both companies; RLS with the WHERE removed; WITH CHECK; no company set → nothing) |
| R2 | A | **A token made for another server is accepted** | Checked twice: `requireMcpAuth` and our own `checkTokenClaims` | `security.test.ts` "1. tokens" |
| R3 | A | **A staff member does a manager's job** (segregation of duties) | Every tool has a scope in `TOOL_POLICY`; a tool with no rule is refused; the role is read from the database on every request; each manager tool also checks the role itself | `security.test.ts` "2. scopes"; `inventory.test.ts` "3. lifecycle" (staff can't approve or cancel) and "6." (staff can't add suppliers or products); `tenant.test.ts` (demotion takes effect on the next call) |
| R4 | A | **A dangerous action happens without the person really agreeing** | Four tools ask first: `cancel_purchase_order` (type the PO number), `remove_member` (type the email), `update_company_settings` and `update_company_playbook` (type `replace`). Elicitation form where the app supports it, otherwise a two-call fallback. Sealed (HMAC), 5 minutes, bound to company, person, tool and arguments | `security.test.ts` "3. confirmations" |
| R5 | A | **Prompt injection**: a supplier's terms or a PO note tells the AI what to do | Outside text is cleaned, fenced in « » and followed by a notice that it is data; attempts are counted in the audit log. The real protection is R3 and R4: an AI that obeys still can't approve, cancel or remove anything without a manager and a typed word | `security.test.ts` "4. injection" (supplier terms with a fake `<system>` tag and hidden characters; an instruction in a PO note does not approve the order) |
| R6 | A | **Stock goes negative, or two sales use the last units** | Each movement for a product takes a per-product lock (`pg_advisory_xact_lock`) and is refused if it would go below zero | `inventory.test.ts` "2." (ten simultaneous sales of 5 against 30: exactly six succeed, stock ends at 0) |
| R7 | B | **The stock history is rewritten** | `stock_movements` and `purchase_order_lines` are append-only for the server's role; nothing can be deleted; a correction is a new adjustment row | `cross-tenant.test.ts` "6." (DELETE, UPDATE, TRUNCATE → 42501); `db/checks/roles.sql` checks 9 and 10 |
| R8 | B | **A purchase order skips approval, or stock is received before the supplier is paid** | Only `submitted → approved → placed → paid → received` and `submitted/approved/placed → cancelled` are allowed, each in one guarded UPDATE, and the database CHECKs keep each step's who-and-when stamps in line with the status; recording a payment is managers only; a paid order can't be cancelled; auto-approval only at or under the playbook's limit, recorded as `auto:under-approval-limit` | `inventory.test.ts` "3." and "4." |
| R9 | B | **Bad or oversized input** reaches the database | Strict Zod 4 schemas; SQL values only as parameters; PO numbers must look like `PO-1003` | `security.test.ts` "5. input" |
| R10 | B | **A secret reaches a log, a result or GitHub** | `redact()`; logs hold IDs and codes only; `npm run security:check`; `.dev.vars` and `.secrets/` git-ignored | `security.test.ts` "6. secrets"; `telemetry.test.ts` |
| R11 | B | **A stolen token or a runaway loop** | 300 reads and 20 writes a minute per person, counted in the person's own Durable Object | `security.test.ts` "7."; `user-state.test.ts` (25 simultaneous writes: exactly 20 run) |
| R12 | B | **Nobody can tell who did what** | Append-only audit log of every tool call (who, app, tool, outcome, short code); managers read it | `security.test.ts` "8. the audit log" |
| R13 | B | **Authority used after it is gone** | Membership and role re-checked on every request | `cross-tenant.test.ts` "8." (removed → 403; demoted → Forbidden, nothing changes) |
| R14 | C | **A confirmation is replayed** | Bound to the same arguments, 5 minutes; every confirmed action is safe to repeat | `security.test.ts` "3." |
| R15 | B | **Staff (or an outside prep centre with a staff login) learn what the company pays its suppliers** | Least privilege on data, not just actions: one check (`seesCosts` in `src/index.ts`) nulls every unit cost, line total, order total and stock value for staff, and the text leaves them out; the screens hide those columns. The server still applies the approval limit to the real total | `inventory.test.ts` "7. costs are for managers only" (no amount in any staff result; the manager sees the same order's total) |
| R16 | B | **Indirect clues to costs that staff can still get** (a known, accepted residual risk of R15) | (1) The approval rule is applied to the real total, so staff see only "approved automatically" or "waiting for a manager". By trying quantities of one product, a determined staff member could narrow down roughly what an order costs. (2) The approval limit itself is readable by staff through the settings and playbook tools. (3) Anything a manager types into a free-text field (supplier terms, order notes) is shown as written, so no price should be typed there. **Accepted** for a prep-centre login that is trusted by the owner; the full fix is to make the approval status invisible to staff, or to give an outside prep centre a narrower "receive only" role (version 2, item 7). Staff still never receive a unit cost, line total, order total or stock value from any tool or screen | `inventory.test.ts` "7. costs are for managers only" proves no amount is returned; the three clues above are not tested away, only documented |

## 4. What we accept (the honest list)

1. **The two-call fallback is only as strong as the app.** Where an app has no elicitation, the model makes both calls. Elicitation (Claude) shows the form to the person.
2. **A confirmation is not single-use** within its five minutes. Cancelling the same order twice, removing the same person twice or saving the same setting twice changes nothing the second time.
3. **The approval limit trusts the playbook.** A manager who sets a very high limit lets every order through automatically; the audit log records who changed the playbook.
4. **Receiving is all or nothing.** A part delivery can't be received in part; the workaround is to receive the order and record an adjustment for the missing units.
5. **The sign-in pages** rely on Better Auth's own protections and rate limiter.

## 5. Secrets: where each one lives and how to rotate it

| Secret | Lives in | Protects | How to rotate | What happens |
| --- | --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Wrangler secret; `.dev.vars` locally | sign-in cookies, token keys | `npx wrangler secret put BETTER_AUTH_SECRET`, then deploy | everyone is signed out and reconnects |
| `CONFIRM_SECRET` | Wrangler secret; `.dev.vars` locally | the seal on confirmations | `npx wrangler secret put CONFIRM_SECRET` | open confirmations stop working; the person is asked again |
| Neon **owner** string | Notepad; `.dev.vars` (dev branch) and `$env:DATABASE_URL` (live branch) | migrations and seeding only | Neon console, the branch, **Roles**, reset `neondb_owner` | nothing live changes |
| `stockroom_app` password | `.secrets/` (git-ignored) and inside Hyperdrive | the Worker's database access | `npm run db:app-role production`, then `npm run hyperdrive:update` | run both one after the other |

## 6. How to run the proof yourself

```powershell
npm run security:check   # secrets, tokens, logs, one home for the database
npm test                 # every test, in the real Workers runtime, against your step-21-dev branch
npm run db:check         # the database roles and row-level security
```
