# Observability: where to look when something breaks

Accounting picture: the **audit log** (step 16) is the signed ledger of *who did what*. This page is about the
**time sheet and the incident book**: how long each job took, where the time went, and what happened when
something went wrong. Three tools, from the coarsest to the finest:

| What | Answers | Where |
| --- | --- | --- |
| **Logs** | "What did the server say about this call?" | Cloudflare dashboard, your Worker `learn-mcp-step-19`, **Observability**, **Events** (Workers Logs) |
| **Traces** | "Where did the time go inside this one call?" | Same place, **Traces** |
| **Metrics** | "Is it getting slower or failing more often?" | Your Worker's page, **Metrics** (requests, errors, CPU time, duration) |
| **Audit log** | "Who did this, and was it allowed?" | In Claude or ChatGPT, ask an admin to run the tool `list_audit_log` |

(Cloudflare moves menu items around now and then. If a name here is not where I say, search the dashboard for
"Workers Logs" or "Traces".)

## What every log line looks like

One line of JSON per event. The most useful is `tool_call`, written once for **every** tool call, however it ends:

```json
{"event":"tool_call","tool":"list_orders","orgId":"…","userId":"…","requestId":"…","durationMs":184,"outcome":"ok"}
```

| Field | Meaning |
| --- | --- |
| `tool` | Which tool ran. |
| `orgId`, `userId` | The company and the person, from the verified token. (IDs, not names or emails.) |
| `requestId` | The one ID that ties together **all** lines of one request: `mcp_request` (arrived), `tool_call` (the tool), `mcp_response` (answered, with the HTTP status and `ms`). Search for it to see the whole story. |
| `durationMs` | How long the tool took, in milliseconds. |
| `outcome` | `ok`, `error` (something broke), `refused` (the rules said no: wrong role, rate limit, missing scope), `confirmation_requested`, `declined`. |
| `detail` | A short reason code, such as `rate_limited`, `forbidden_role`, `tool_reported_error`, `exception`. Only letters, digits and a few symbols. |
| `errorType` | Only when a tool crashed: the kind of error (`TypeError`), **never** its message. |

### What is never in a log line

Tool **arguments** (a customer's name, an amount, a search text), tool **results** (rows), tokens, passwords,
connection strings, confirmation tokens, webhook secrets, error messages that might quote a row. This is not
a promise on paper: `tests/telemetry.test.ts` calls a tool with a secret-looking search text and fails if it
appears in any line, and `tests/security.test.ts` searches a whole session for every secret.
Other lines you will see: `database_error` (with Postgres's error code), `rate_limited`, `token_refused`,
`scope_refused`, `import_batch`, `event_published`, `event_delivery_gave_up`.

## Finding things in Workers Logs

Open **Observability** and use the query builder (or the search box):

| I want to know… | Filter / group |
| --- | --- |
| Everything that happened in one request | `requestId` equals the ID (from a log line, or from the problem report) |
| Which tools fail most | filter `event` = `tool_call` and `outcome` = `error`; group by `tool`; count |
| Which tool is slowest | filter `event` = `tool_call`; group by `tool`; calculate **p95** of `durationMs` |
| What one company experienced | filter `orgId` equals the company's ID |
| Whether someone is being rate limited | filter `event` = `rate_limited` |
| Whether sign-in tokens are being refused | filter `event` = `token_refused` or `scope_refused` |
| Database trouble | filter `event` = `database_error` and read `code` (for example `57P01`: the database restarted or was asleep) |

## Reading a trace

Every tool call is one **span** named `tool <name>`. Inside it you will see child spans, as boxes on a timeline:

| Span | What it covers |
| --- | --- |
| `tool <name>` | The whole call (attributes: `tool.name`, `org.id`, `request.id`, `tool.outcome`) |
| `db.transaction` | One database transaction: connecting through Hyperdrive, the queries and the commit (attributes: `org.id`, `db.binding`, `db.write`) |
| `queue.send order-imports`, `queue.send events` | Putting messages on a queue (`queue.messages` = how many) |
| `workflow.create sales-report` | Starting the report Workflow |

The attributes hold IDs and counts, never data. How to read it: find the slow tool call, open its trace and look
for the widest child box. *Mostly waiting before the first query?* Look at how the Worker reaches Neon
(Hyperdrive, or a sleeping branch). *Many small `db.transaction` boxes in a row?* A tool that asks the database one
thing at a time. *A wide `queue.send`?* The queue is slow or the batch too big.

Workers also add spans by themselves for `fetch`, KV and Durable Object calls, so they appear in the same trace.

## When something breaks: five questions

1. **Did the request reach us?** Look for `mcp_request` with the person's company. No line: the problem is before
   the server (sign-in, the client app, Cloudflare). A `token_refused` line says why.
2. **Did it get past the rules?** `scope_refused`, `rate_limited`, or a `tool_call` with `outcome` = `refused`.
3. **Did the tool fail?** `tool_call` with `outcome` = `error`; `detail` and `errorType` say how. For database
   trouble, the neighbouring `database_error` line has Postgres's code.
4. **Was it slow?** `durationMs`, then the trace: which child span is the wide one?
5. **Who did it?** The audit log (`list_audit_log`), for who, which tool, and whether it was allowed.

Background work (imports, reports, events) writes its own lines (`import_batch`, `event_published`, ...) with the
company and the request that started it, so you can follow a job after the person has closed the chat.

## Cost and sampling

`wrangler.jsonc` keeps **every** log and trace (`head_sampling_rate: 1`), which is right while the server is
small. Workers Logs and traces have free allowances and then per-event prices (see Cloudflare's pricing page).
When real traffic arrives, lower `head_sampling_rate` (0.1 keeps one request in ten) and keep the `tool_call`
lines, which are small and answer most questions.
