# Automated eval results

Run at 2026-12-08 17:00 UTC.

## Part 1: choice only

Tool definitions from evals/tools.snapshot.json. Model: claude-sonnet-5-5.

| # | Who | Prompt | Expected | Chose | Result | Note |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | sales manager | How are sales going this year? Give me a chart by month. | get_sales_summary | get_sales_summary | PASS |  |
| 2 | sales manager | Which products sell best? Show me a ranking. | get_sales_summary | get_sales_summary | PASS |  |
| 3 | sales manager | Who were my top 5 customers in November? | get_sales_summary | get_sales_summary | PASS |  |
| 4 | sales staff | Show me last week's orders from Hassan Wholesale. | list_orders | list_orders | PASS |  |
| 5 | sales staff | Which orders included basmati rice? | list_orders | list_orders | PASS |  |
| 6 | sales manager | Which customers haven't ordered in the last three months? | answer_business_question | answer_business_question | PASS |  |
| 7 | sales manager | Are there any products we have never sold? | answer_business_question | answer_business_question | PASS |  |
| 8 | sales manager | How much revenue comes from each city? | answer_business_question | answer_business_question | PASS |  |
| 9 | sales manager | What's new today? Did any orders come in? | list_recent_events | list_recent_events | PASS |  |
| 10 | sales manager | Have we reached this month's sales target yet? | list_recent_events | get_company_playbook | FAIL (tool) | chose get_company_playbook |
| 11 | sales staff | I want to enter a new order for Lahore Traders: 5 bags of Basmati R... | open_order_form | open_order_form | PASS |  |
| 12 | sales staff | Start an order for me: 10 bags of basmati rice. I will add more in ... | add_to_draft | find_products | FAIL (tool) | chose find_products |
| 13 | sales staff | What's in my draft order right now? | view_draft | view_draft | PASS |  |
| 14 | sales staff | Throw away my draft, I want to start over. | clear_draft | clear_draft | PASS |  |
| 15 | sales staff | The draft looks right. Place the order. | submit_draft | view_draft | FAIL (tool) | chose view_draft |
| 16 | sales manager | Build me the year-end sales report for the 2025 fiscal year. | generate_sales_report | get_company_settings | FAIL (tool) | chose get_company_settings |
| 17 | sales manager | How is sales report 3f2b9c1e-6d4a-4b7e-9a10-5c8d2e1f7a64 doing? | get_report_status | get_report_status | PASS |  |
| 18 | sales manager | I have checked the figures. Approve report 3f2b9c1e-6d4a-4b7e-9a10-... | approve_report | approve_report | PASS |  |
| 19 | sales manager | Import these past orders: order_no,date,customer,product,quantity S... | bulk_import_orders | none | FAIL (no tool) | the model called no tool |
| 20 | sales manager | How is import 7c1e4a52-90b3-4d6f-8e21-b5a9d3c4f0e8 going? | get_import_status | get_import_status | PASS |  |
| 21 | sales staff | What is our discount policy for big orders? | search_sales_policy | search_sales_policy | PASS |  |
| 22 | sales staff | Can a customer return rice after opening the bag? What do our rules... | search_sales_policy | search_sales_policy | PASS |  |
| 23 | sales staff | What do we sell that a customer could use to wash dishes? | find_products | find_products | PASS |  |
| 24 | sales manager | What currency do we report in, and which month does our financial y... | get_company_settings | get_company_settings | PASS |  |
| 25 | sales manager | Change our reporting currency to USD. | update_company_settings | update_company_settings | PASS |  |
| 26 | sales manager | Who is on my team, and who are the admins? | list_company_members | list_company_members | PASS |  |
| 27 | sales manager | Invite fatima@example.com to join us as an admin. | invite_member | invite_member | PASS |  |
| 28 | sales manager | Who did what in our system recently? Show me anything that was refu... | list_audit_log | list_audit_log | PASS |  |
| 29 | sales staff | Which companies am I a member of? | list_my_companies | list_my_companies | PASS |  |
| 30 | sales staff | What tables are in our sales database, and how are they connected? | describe_schema | describe_schema | PASS |  |

Passed 25 of 30. Overlaps 0. Failed 5.
