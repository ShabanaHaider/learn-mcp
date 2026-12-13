# Architecture: the boundaries of the Stockroom Inventory server

When coding agents write most of the changes, nobody can read every line. So instead of trusting every
line, we guard the **shape** of the server: a few boundaries that every change must stay inside, and a
check that blocks any change that crosses one (book lesson 15.10, *Architecture is the control*).

> **Accounting picture.** This is the firm's **chart of authorities**: only the cashier opens the till, only
> the finance manager signs cheques, only the bank reconciliation clerk touches the bank statement.
> `scripts/check-architecture.sh` is the auditor who walks the building and fails any door that is open to
> the wrong person. The auditor is not smart: it can only check that a word appears in the right file. That
> is still enough to catch the careless mistake an agent makes at 2 a.m.

> These eight rules came over from the sales server (steps 17 to 20) and still hold for Stockroom Inventory,
> with R5 tightened: the capstone has two secrets, not three. If you change a rule, change **this file and the
> check in one commit and the code in another**, never both together.

## The rules

| # | Rule | Why it matters | Where it is enforced |
| --- | --- | --- | --- |
| **R1** | Only `src/db.ts` imports the Postgres driver (`pg`) as code. Other files may use its **types** only. Tools get data through `forTenant()`. | If a tool opens its own connection, it can skip the company wall. | `check-architecture.sh` R1 |

| **R2** | Only `src/db.ts` opens a transaction (`BEGIN`) or sets the company (`set_config('app.tenant_id', ...)`). | The company is set once per transaction, in one place, so no query runs "as nobody" or "as everybody". | R2 |

| **R3** | Only `src/tenant.ts` and `src/settings.ts` use the KV cache (`TENANT_CACHE`), and every call takes its key from `tenantKey()`. | A key built by hand might forget the company, and two companies would share an answer. | R3 |

| **R4** | Only `src/user-state.ts` builds Durable Object IDs (`idFromName`), from `tenantObjectName()`. | A Durable Object named without the company could be shared by two companies. | R4 |

| **R5** | Each secret has one home: `src/auth.ts` reads `BETTER_AUTH_SECRET`, `src/confirm.ts` reads `CONFIRM_SECRET`. Nothing reads `DATABASE_URL`: the Worker reaches Neon through Hyperdrive. | Secrets used in many places leak from many places. | R5 |

| **R6** | No tool's **input** schema has a company or user ID field (`orgId`, `userId`, ...). | The company and person come only from the verified token. A field would let a model, or text it read, choose them. | R6, and `tests/contract.test.ts` on the real tool list |

| **R7** | `widgets/` never imports `src/`, and `src/` never imports `widgets/`, `tests/`, `scripts/` or `evals/`. | Widgets are separate pages that run in the chat app; the Worker must not depend on test or script code. | R7 |

| **R8** | Only `src/telemetry.ts` calls the tracing API. Everything else uses `span()`. | `span()` is where we make sure no data goes into a trace. | R8 |

## Known exceptions (written down so they cannot spread)

None.

## The shape in one picture

```mermaid
flowchart LR
  Client["Claude / ChatGPT"] -->|"POST /mcp + token"| Index["src/index.ts<br/>verify token, guardTool"]
  Index --> Tenant["src/tenant.ts<br/>company, person, role"]
  Index --> Inventory["src/inventory.ts<br/>SQL for the 29 tools"]
  Inventory --> DB["src/db.ts<br/>forTenant(): BEGIN, set company, COMMIT"]
  DB -->|Hyperdrive, stockroom_app| Neon[("Neon Postgres<br/>row-level security")]
  Index --> State["src/user-state.ts<br/>UserState Durable Object<br/>draft + rate limits"]
  Index --> Settings["src/settings.ts<br/>KV cache"]
  Index --> Skills["src/skills.ts<br/>weekly-reorder-review + company-playbook"]
  Index --> Widgets["src/widgets.ts<br/>4 ui:// screens"]
```

## What the check can and cannot catch

It **can** catch: a forbidden import, keyword or call in a file that is not on the rule's list.
It **cannot** catch: the same thing written another way (a value built by joining strings, a dynamic
`import()`), the *meaning* of a value (is this KV key really prefixed by the company? the cross-tenant tests
check that), or code outside `src/` and `widgets/`. It fails, rather than passes, if a folder is missing, a
search breaks, or a rule no longer finds the thing it guards (a "stale" rule).

## Running it

```powershell
npm run architecture:check       # the check; npm test runs it first, and CI runs it on every push
npm run architecture:selftest    # plants one violation per rule in a temporary copy and expects the check to fail
```

It needs **bash**. On Windows that is Git Bash, which comes with [Git for Windows](https://git-scm.com/download/win).
