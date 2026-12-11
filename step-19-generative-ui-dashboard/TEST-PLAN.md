# Cross-client test plan (Step 18)

Run this on **staging first**, then repeat the starred items (★) on **production** after a release.
Three clients: **claude.ai or Claude Desktop** (primary) and **ChatGPT** (custom MCP server).
Staging: `https://learn-mcp-step-19-staging.shaidera-us.workers.dev/mcp`
Production: `https://learn-mcp-step-19.shaidera-us.workers.dev/mcp`
Mark each box `[x]` for Claude (C) and ChatGPT (G) separately, or write what went wrong. Use test companies only.

## A. Connect and sign in
- [x] ★ C / G: add the `/mcp` address as a custom connector; the sign-in page opens and the connection is accepted. (Claude and ChatGPT passed on production, 2026-12-11)
- [x] ★ C / G: sign in as a company admin (company A); `list_my_companies` shows only company A. (Claude and ChatGPT passed on production, 2026-12-11)
- [x] C / G: sign in as a member of company B in another chat; company A's data never appears. (Claude passed on production as company B's admin, 2026-12-11: no orders, SO-1160 not visible, no draft. ChatGPT not run)

## B. Every tool (read-only first)
Ask in natural words, never the tool's name. Mark which tool ran.
- [x] ★ `get_sales_summary` (widget: sales chart): "How are sales going this year, by month?" (Claude and ChatGPT passed on production, 2026-12-11)
- [x] ★ `list_orders` (widget: orders table): "Show me last week's orders." (Claude and ChatGPT passed on production, 2026-12-11)
- [ ] `find_products`, `describe_schema`, `answer_business_question`, `compare_designs` (Claude passed 2026-12-11; `find_products` fell back because search is not set up; ChatGPT not run)
- [ ] `search_sales_policy`, `get_company_playbook`, `get_company_settings` (Claude passed 2026-12-11, no policy documents loaded; ChatGPT not run)
- [ ] `list_company_members`, `list_audit_log`, `list_recent_events`, `get_import_status`, `get_report_status` (Claude passed `list_company_members`, `list_audit_log` and `list_recent_events`; ChatGPT not run)
- [ ] `view_draft`, `open_order_form` (widget: order form) (`open_order_form` passed in Claude and ChatGPT. `view_draft` passed in Claude; in ChatGPT the draft was shown, but the screenshot does not prove `view_draft` itself ran)

## C. Tools that change data (staging company only, confirm only where asked)
- [ ] `add_to_draft`, `clear_draft`, `submit_draft`, `create_order` (ChatGPT built a draft with `add_to_draft`; nothing submitted. Other write tools not run on production)
- [ ] `bulk_import_orders` then `get_import_status` (background queue)
- [ ] `start_sales_report`, `generate_sales_report` (widget: task status), `approve_report`, `cancel_sales_report` (Claude found an existing report; not approved; ChatGPT not run)
- [ ] `add_policy_document`, `update_company_playbook`, `update_company_settings`
- [ ] `invite_member`, `remove_member`: each asks for confirmation first; answering "no" changes nothing. (Claude created an invitation with no separate confirm box; ChatGPT not run)

## D. Widgets (screens inside the chat)
- [ ] sales chart, orders table, order form, task status: each appears, fits the chat width, follows light and dark theme, and
      shows data only for the signed-in company. Result: sales chart, orders table and order form pass in Claude and ChatGPT; the task-status widget was not seen (see Results).

## E. Tenant isolation on staging (before every production release)
- [ ] The cross-tenant suite passes: `npm test` (the suite is `tests/tenancy/`); CI runs it on every push.
- [ ] As company B, ask for company A's order numbers and members: the answer is "not found" or empty. (Done on production in Claude: company A's order SO-1160 was not found. Members not asked)
- [ ] Staging holds no production data, and no setting or secret is shared between the two environments.

## F. Differences to record (the two apps are not identical)
Write one line each in NOTES.md: a widget that renders differently, a tool the model picked differently, a confirmation that
looked different. These are the bugs users would otherwise find first.

## Evidence for the submission
Save `claude.png` and `chatgpt.png` in this folder: each shows the **production** server passing the plan (a chat with a
chart or table, and a confirmation). Crop out anything private.

---

## Results: run on production, 2026-12-11 (Claude and ChatGPT)
Server: `https://learn-mcp-step-19.shaidera-us.workers.dev/mcp`. Signed in as the admin of one test company (Aamir Hassan's company), seeded with the demo data. C = Claude. G = ChatGPT.

| Item | C | G | Notes |
| --- | --- | --- | --- |
| A. Connect, sign in, consent page | pass | pass | The first attempt failed with "Server not responding": the free-plan KV write limit for the day was used up (`KV put() limit exceeded`, seen with `wrangler tail`). It worked after the daily reset. |
| A. `list_my_companies` shows only my company | pass | pass | One company, role admin. ChatGPT also mentioned "not Indus Retail", a name from outside this test; worth checking that no other connector is attached. |
| A. Member of company B never sees company A | pass | not run | Signed in to Claude as the admin of Imran's company (company B, no data). Today's orders: none. Order SO-1160 (company A's): not shown, "no orders". My draft: none, although company A's user has a draft. Evidence `claude-6.png`. |
| B. `get_sales_summary` (sales chart) | pass | pass | Claude: PKR 3,035,180 from 146 orders. ChatGPT, later: PKR 3,055,080 from 147 orders, because test order SO-1159 had been added in between. |
| B. `list_orders` (orders table) | pass | pass | 11 November orders. "Last week" correctly returned none, because the demo data ends in November. |
| B. `open_order_form` (order form widget) | pass | pass | Customer and 10 x Basmati Rice 5kg pre-filled, total PKR 19,900. The form was then submitted: `list_orders` for today confirms SO-1159 (Basmati Rice 5kg x 10, PKR 19,900) was saved. |
| C. `generate_sales_report` | pass (existing report found) | not yet run | An in-progress report for fiscal 2025-26 existed, so Claude checked it rather than starting a second one. I did not approve it. |
| C. `invite_member` | partly | not yet run | It created a 48-hour member invitation. Claude showed no separate "are you sure?" box here. |
| D. Widgets: chart, table, form | pass | pass | Each showed the signed-in company's data. Light and dark theme not checked. |
| D. Task-status widget | not seen | not yet run | The report already existed, so no progress screen appeared. |
| E. Cross-tenant suite (`tests/tenancy/`) | pass (not app-specific) | pass (not app-specific) | Automated tests, not run in either app: 342 of 342 passed locally, and the CI `test` job was green before the production release. |
| B. `find_products` | pass with a fallback | not yet run | Meaning-based search said it is not set up for this company (`npm run embed` has not been run on production). Claude fell back to `answer_business_question` and `describe_schema` and still found the one rice product. |
| B. `describe_schema` | pass | not yet run | Five tables with row counts. |
| B. `answer_business_question` | pass | not yet run | Best customers and inactive customers answered correctly. |
| B. `search_sales_policy` | pass (nothing to find) | not yet run | No policy documents loaded, and Claude said so rather than guessing. |
| B. `get_company_playbook`, `get_company_settings` | pass | not yet run | Currency PKR, financial year starts in July, large-order threshold PKR 100,000. Playbook still empty. |
| B. `list_company_members`, `list_audit_log` | pass | not yet run | One admin member. The log showed that day's tool calls. |
| B. `list_recent_events` | pass | not yet run | One `order.created` event, SO-1159, PKR 19,900 for Lahore Traders, the test order submitted from the order form (confirmed with `list_orders`). |
| B. `view_draft` | pass | not yet run | "There is no draft order." |
| B. `compare_designs` | pass | not yet run | First prompt (about a dashboard) was the wrong question, so Claude correctly did not run it. With "compare the flat spreadsheet with the normalized tables" it ran four checks and showed the flat design giving wrong totals (PKR 3,187,950 vs 3,319,960). |
| B/C. `add_to_draft` and `view_draft` | `view_draft` only | pass | In ChatGPT: "Add 10 bags of Basmati Rice 5kg to a draft order for Lahore Traders, but don't submit it" built a draft (PKR 19,900, expires in 24 hours) and showed it. Claude's `view_draft` correctly said there was no draft. |
| ChatGPT only: order form saved an order | n/a | note | The form widget in ChatGPT showed "Order SO-1160 saved" (Red Chilli Powder 200g x 4, PKR 1,520), while the chat text still said "No order has been saved yet". `list_orders` for today confirms SO-1160 (PKR 1,520) was saved. |
| C. Other tools that write data (`submit_draft`, `clear_draft`, `bulk_import_orders`, `approve_report`, `cancel_sales_report`, `update_*`, `remove_member`, `add_policy_document`) | not run | not run | Covered by the automated tests; the plan says to run these on the staging company only. Two test orders were saved through the order form and confirmed with `list_orders`: SO-1159 (PKR 19,900) and SO-1160 (PKR 1,520), both for Lahore Traders, total PKR 21,420. |

### ChatGPT run (production, same company and data as the Claude run)
ChatGPT (custom MCP server in Plugins), signed in as the admin of Aamir Hassan's company. Screenshots: `chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`.

| Prompt | Result | Evidence |
| --- | --- | --- |
| Which company am I signed in to, and what is my role? | pass: Aamir Hassan's company, admin | `chatgpt.png` |
| How are sales going this year, by month? | pass: sales chart widget (PKR 3,055,080, 147 orders) | `chatgpt.png` |
| Show me last week's orders, then November's top 5 | pass: "no orders" for last week, then the orders table and a correct top 5 | `chatgpt-2.png` |
| Open the order form for Lahore Traders | pass: form with Lahore Traders pre-selected | `chatgpt-2.png`, `chatgpt-3.png` |
| Add 10 bags of Basmati Rice 5kg to a draft for Lahore Traders, don't submit | pass: draft built and shown (PKR 19,900, expires in 24 hours), nothing submitted | `chatgpt-3.png` |
| Show me all orders placed today | pass: SO-1160 and SO-1159, PKR 21,420, the same answer as Claude | `chatgpt-4.png` |
| Draft shared across apps: a draft line added in Claude (Red Lentils), then "Show me my draft order" in ChatGPT | pass: ChatGPT showed the draft made in Claude, because the draft is stored on the server per user, not in the app | reported by me; no screenshot |
| Company B isolation | run in Claude instead (see the table above) | `claude-6.png` |

### Differences noticed between Claude and ChatGPT
- ChatGPT added its own summary cards and a second bar chart under the sales widget. Claude showed the widget and a text summary only.
- In ChatGPT the order-form widget showed "Order SO-1160 saved" while the chat text said "No order has been saved yet", so the model's text did not know what the user did inside the widget.
- Claude lists each tool call ("Used Stockroom Step 18: ..."). ChatGPT shows "Worked for N seconds" and one short "Opened <tool title>" line.
- Not a like-for-like test: for a vague "start an order" request, Claude opened the order form; for an explicit "add ... to a draft" request, ChatGPT built a draft.

Evidence files in this folder:
- ChatGPT: `chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`, `chatgpt-4.png` (today's orders, matching Claude).
- Claude: `claude.png` (main), `claude-2.png`, `claude-3.png`, `claude-4.png`, `claude-5.png`, `claude-6.png` (company B isolation).
- Pipeline and release: `deploy_production.png`, `deployment_cloudflare.png`, `deployment_list.png`.
