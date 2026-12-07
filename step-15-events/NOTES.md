# Step 15 notes: Events

**Live MCP URL:** https://learn-mcp-step-15.shaidera-us.workers.dev/mcp (deployed 7 Dec 2026; working in Claude as Hassan and in ChatGPT as Imran, read through the `list_recent_events` fallback tool)

## What this step does

Stockroom's managers want to **hear** when something happens (a new order, the monthly target crossed) instead of asking every hour. Step 15 adds two business **events** with the MCP **Events extension** (`io.modelcontextprotocol/events`, Beta), plus a plain tool for apps that don't support it yet.

| Event | When | What it carries (small, no personal data) |
| --- | --- | --- |
| `order.created` | `create_order` or `submit_draft` saves an order | order number, date, customer **name**, total, number of lines |
| `sales.threshold_reached` | an order takes this month's sales over the company playbook's **monthly revenue target** | month, month total, target, number of orders, the order that crossed it. Sent **once** per month and target |

| Method or tool | What it does |
| --- | --- |
| `events/list` | The two event types, their filters (`min_total_pkr` for orders), their payload schemas and their delivery modes (`poll`, `webhook`) |
| `events/poll` | "Anything new after this cursor?" Nothing is stored per app. The cursor is sealed with the company inside it |
| `events/subscribe` / `events/unsubscribe` | Webhook delivery: an `https` address that must pass a handshake, plus a `whsec_` secret. Every POST is signed (Standard Webhooks) |
| `events/stream` (push) | Not offered: answers `-32026 Unsupported`, so the app uses poll or webhook |
| `list_recent_events` | **The fallback tool**: the same events, for apps without the extension |

**How an event travels.** The order and its event are saved in **one transaction** (the transactional outbox, table `events_outbox`). After the commit, the event goes on the `learn-mcp-step-15-events` queue, so a slow app never makes `create_order` wait. The queue's consumer POSTs it to every webhook subscriber **in the same company**. If the send to the queue fails, a **cron every 5 minutes** (the sweeper) sends it again. If an order rolls back, its event rolls back with it, and nothing is ever sent.

**Duplicates.** Every event has an **event ID**. Each subscriber's Durable Object remembers which event IDs it already received. So the same queue message delivered twice, or two copies at the same moment, sends **one** POST. A failed POST is retried with the same `webhook-id`.

## Where subscriptions live: the trade-off

The README asked me to choose between:
- **(a) per person**, in each user's `UserState` Durable Object (step 11). This is simple and private to that person. But a **company-wide** event such as `sales.threshold_reached` must then find every subscribed person.
- **(b) one Durable Object per company**. It gives one place to fan out from, but it holds every member's webhook addresses and secrets together.

**What the code does:** (a), plus a small `event_subscribers` table in Neon (under row-level security) that lists **who** in each company has subscriptions, without the addresses or secrets. The consumer reads that list for the event's company, then asks each person's own object. "Sent only once" for the threshold is enforced **in the database**, in the same transaction (a unique key per month and target), because it is a company-wide fact.

when there are 500 people in one company then Keep all the company's addresses and secrets in one drawer. Sending to everyone is easy, one place. But everyone's secrets now sit together unlike kept subscriptions in each person's own drawer to keep the secrets.

## Tenant isolation and authority at delivery time

- An event can only reach subscribers of **its own company**. They are read from that company's `event_subscribers` rows, and their Durable Objects are named `org:<orgId>:user:<userId>` (`tests/tenancy/cross-tenant-events.test.ts`, 6 tests: A's order reaches A's webhook only, never B's; a forged message finds nothing; B never sees A's events; A's cursor gets the same error as a made-up one; B can't remove A's subscription).
- **Re-checked at delivery:** a subscriber removed from the company gets nothing, and loses every subscription on the spot (`tests/events.test.ts`, section 6).
- **Webhook addresses are checked by us**, at subscribe time and again before every POST: `https` only, port 443, no password in the address, no local names, and no private or cloud-internal IPs (including a public-looking name that points to one). Redirects are never followed.

It simply means that the data and notes of each customers will be kept seperate and isolated from other customers. Authority at Delivery time means that the server will check at the time of delivery of notes at the notes will be recieved by the correct recipient

## Client support (from the client support matrix)

Checked on 7 Dec 2026: the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) has **no Events column at all**. It lists only MCP Apps, OAuth Client Credentials, Enterprise-Managed Authorization and Skills, so it says nothing about Events in Claude or in ChatGPT yet. (The step README says that as of November 2026 Claude has no Events support and ChatGPT supports webhook delivery only.)

What I saw in practice: both apps read the events through the plain **`list_recent_events`** tool, which is exactly the fallback this step builds. Everything else on the server (sign-in, orders, widgets, tasks) works the same in both apps.

## Tests

Expected: **255** (226 from step 14, plus 23 in `tests/events.test.ts` and 6 in `tests/tenancy/cross-tenant-events.test.ts`). `npm run db:check`: **110 checks**.

`npm test` on 7 December 2026, against the step-15-dev branch: 255

`npm run db:check`: how many checks passed 110

## What I saw in Claude and ChatGPT

**Claude, as Hassan (Hassan Wholesale, shared tier)** (screenshot `claude.png`):
- **A.** "Has anything happened in my company recently?": `list_recent_events` found **nothing** in the last 72 hours or 30 days (the outbox is new in step 15).
- **B.** "New order for Lahore Traders: 10 bags of Basmati Rice 5kg": the order form opened pre-filled (PKR 19,900), I confirmed it, and "Any new events?" showed **one `order.created`**: order **SO-1159**, Lahore Traders, 1 line, PKR 19,900. No email or city in it.
- **C. and D.** I set the monthly revenue target to **PKR 50,000**, then ordered 20 Cooking Oil 5L for Karachi Foods (PKR 49,000). "What happened since you last checked?" showed **order SO-1160** and **"Target reached: December sales are now PKR 68,900 from 2 orders"**, crossed by SO-1160. SO-1159 was not repeated.
- **E.** Claude offered the December sales summary chart or a sales report. I asked "Show me this month's sales" and it showed the **sales chart widget**: revenue PKR 68,900, 2 orders. That is the event leading to a widget.
- **F.** _(whether a second threshold event appeared after one more small order)_

**ChatGPT, as Imran (Indus Retail, dedicated tier)** (screenshot `chatgpt.png`):
- **B.** "New order for Lahore Traders: 10 bags of Basmati Rice 5kg": the order form opened pre-filled (PKR 19,900), as in Claude.
- **C.** Asked to set the target to PKR 50,000, ChatGPT first asked "Shall I confirm and save this update?" before saving. "Show our company playbook" later showed **PKR 50,000** (last updated 7 December 2026). I then set it to **PKR 80,000** (answered "yes") for a second test.
- **D.** `list_recent_events` listed **6 events** for Indus Retail: five `order.created` (SO-1159 PKR 19,900, SO-1160 PKR 19,900, SO-1161 PKR 49,000, SO-1162 PKR 5,970, SO-1163 PKR 19,900, total PKR 114,670) and **one `sales.threshold_reached`**. Its raw data: month 2026-12, 3 orders, total PKR 88,800, threshold PKR 50,000, **crossed by SO-1161** (event id c79c85db-ef18-4152-bf95-46f1eb000932, 7 Dec 2026 13:32 UTC). Before SO-1161 December stood at 39,800, after it at 88,800, so SO-1161 is the order that crossed 50,000. The event appears **once**, though SO-1162 and SO-1163 came later.
- **E.** ChatGPT showed the event as a "Sales target reached" card. The "PKR 34,670 above target / 143%" it also showed is ChatGPT's own arithmetic (114,670 today minus 80,000), not part of the event. The event's 88,800 is the total **at the moment of crossing**; 114,670 is the total **today**.
- **Isolation:** Hassan's orders never appeared in Imran's events, and Imran's never appeared in Hassan's. Each company has its own order numbers and its own events.

I have confirmed the Order in F, chatgpt did not show the message as order confirmed infact showing no order has been saved yet but when i asked in the last about any events it showed that order as confirmed. 

I did not see events_poll or webhook_subscribed, so the clients used the fallback tool." 

## In the Cloudflare dashboard


I first click compute and the workders and pages, then i click the https://learn-mcp-step-15.shaidera-us.workers.dev/ and overview which shows four queues from section 3 of SETUP.md: order-imports, order-imports-dlq, events, events-dlq, one domain and one corn trigger (*/5 * * * *)

## Project defence

 tenant-isolation already discussed and video will be uploaded at last step

## Practice questions

1B,2B,3D,4C,5B,6A,7D,8C,9D,10D         Score is 8/10

## Reflection

- **What I learned:** The concept of getting know what event happened at the company without asking every time for the update
- **What was hard, and how I got past it:** The concept of subscription and event was hard
- **What I will learn next on my own:** to study in more depth after submission of this hackathon
