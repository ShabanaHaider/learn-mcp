# Cross-client test plan (Step 18)

Run this on **staging first**, then repeat the starred items (★) on **production** after a release.
Three clients: **claude.ai or Claude Desktop** (primary) and **ChatGPT** (custom MCP server).
Staging: `https://learn-mcp-step-18-staging.shaidera-us.workers.dev/mcp`
Production: `https://learn-mcp-step-18.shaidera-us.workers.dev/mcp`
Mark each box `[x]` for Claude (C) and ChatGPT (G) separately, or write what went wrong. Use test companies only.

## A. Connect and sign in
- [ ] ★ C / G: add the `/mcp` address as a custom connector; the sign-in page opens and the connection is accepted.
- [ ] ★ C / G: sign in as a company admin (company A); `list_my_companies` shows only company A.
- [ ] C / G: sign in as a member of company B in another chat; company A's data never appears.

## B. Every tool (read-only first)
Ask in natural words, never the tool's name. Mark which tool ran.
- [ ] ★ `get_sales_summary` (widget: sales chart): "How are sales going this year, by month?"
- [ ] ★ `list_orders` (widget: orders table): "Show me last week's orders."
- [ ] `find_products`, `describe_schema`, `answer_business_question`, `compare_designs`
- [ ] `search_sales_policy`, `get_company_playbook`, `get_company_settings`
- [ ] `list_company_members`, `list_audit_log`, `list_recent_events`, `get_import_status`, `get_report_status`
- [ ] `view_draft`, `open_order_form` (widget: order form)

## C. Tools that change data (staging company only, confirm only where asked)
- [ ] `add_to_draft`, `clear_draft`, `submit_draft`, `create_order`
- [ ] `bulk_import_orders` then `get_import_status` (background queue)
- [ ] `start_sales_report`, `generate_sales_report` (widget: task status), `approve_report`, `cancel_sales_report`
- [ ] `add_policy_document`, `update_company_playbook`, `update_company_settings`
- [ ] `invite_member`, `remove_member`: each asks for confirmation first; answering "no" changes nothing.

## D. Widgets (screens inside the chat)
- [ ] sales chart, orders table, order form, task status: each appears, fits the chat width, follows light and dark theme, and
      shows data only for the signed-in company.

## E. Tenant isolation on staging (before every production release)
- [ ] The cross-tenant suite passes: `npm test` (the suite is `tests/tenancy/`); CI runs it on every push.
- [ ] As company B, ask for company A's order numbers and members: the answer is "not found" or empty.
- [ ] Staging holds no production data, and no setting or secret is shared between the two environments.

## F. Differences to record (the two apps are not identical)
Write one line each in NOTES.md: a widget that renders differently, a tool the model picked differently, a confirmation that
looked different. These are the bugs users would otherwise find first.

## Evidence for the submission
Save `claude.png` and `chatgpt.png` in this folder: each shows the **production** server passing the plan (a chat with a
chart or table, and a confirmation). Crop out anything private.
