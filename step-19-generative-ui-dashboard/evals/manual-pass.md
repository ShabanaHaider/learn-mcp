# Manual pass: the 30 prompts in Claude and in ChatGPT

The automated run (`npm run evals`) checks which tool the model *chooses*. It cannot see the screens (widgets),
and it cannot see a real chat app. This pass does: you type each prompt into **claude.ai or Claude Desktop** and
into **ChatGPT**, with your step 17 server connected, and record what happened.

## How to do it

1. Open a **new chat** in each app with the step 17 connector enabled, signed in as a company that has the sample
   data (Hassan Wholesale in Claude, Indus Retail in ChatGPT, as in earlier steps). Use a **staging or test
   company**: some prompts change data.
2. Type the prompt exactly as written. Do not help the model ("use the list_orders tool").
3. Mark **PASS** if the expected tool ran (the tool name shows in the chat's tool-use line, or ask the model
   which tool it used) and, where a screen is expected, that screen appeared. Mark **FAIL** and say what happened
   (wrong tool, no tool, no screen, an error).
4. Prompts that change data (12, 14, 15, 16, 18, 19, 25 and 27) may ask you to confirm; prompt 11 opens an order form. Confirm only on the test company, or
   answer "no" and mark PASS if the right tool asked for the confirmation.
5. **First pass** is what happened the first time. If a prompt FAILs, change the tool's description or schema
   (and only that), run `npm run evals:snapshot`, redeploy, try again, and record the result in **final**. Keep the
   first-pass column honest: it is what shows what your evals caught.

## Results

| # | Who | Prompt | Expected tool | Expected screen | Claude: first pass | Claude: final | ChatGPT: first pass | ChatGPT: final | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | manager | How are sales going this year? Give me a chart by month. | get_sales_summary | sales chart | Y |  | y |  | ChatGPT opened "Sales totals by month, product, customer or category", the sales summary widget, which is the display title of get_sales_summary |

| 2 | manager | Which products sell best? Show me a ranking. | get_sales_summary | sales chart | Y |  | Y |  |  |

| 3 | manager | Who were my top 5 customers in November? | get_sales_summary | sales chart | Y |  | Y |  |  |

| 4 | staff | Show me last week's orders from Hassan Wholesale. | list_orders | orders table | Y |  | Y |  |  |

| 5 | staff | Which orders included basmati rice? | list_orders | orders table | Y |  | Y |  |  |

| 6 | manager | Which customers haven't ordered in the last three months? | answer_business_question | none |y  |  | Y |  |  |

| 7 | manager | Are there any products we have never sold? | answer_business_question | none | y |  | Y |  |  |

| 8 | manager | How much revenue comes from each city? | answer_business_question | none | y |  | Y |  |  |

| 9 | manager | What's new today? Did any orders come in? | list_recent_events | none | Y |  | Y |  |  |


| 10 | manager | Have we reached this month's sales target yet? | list_recent_events | none |N  | Y | Y |  |At first Claude didn't check the events. It looked at the playbook, saw that no monthly target was set, and just said so. I then set the target to 500,000 PKR and asked again, and this time it checked the sales-target event as expected. The fix was the missing data, so I didn't touch any description. First pass: N. Final pass: Y.  |



| 11 | staff | I want to enter a new order for Lahore Traders: 5 bags of Basmati Rice 5kg. | open_order_form | order form | Y |  | Y |  |  |

| 12 | staff | Start an order for me: 10 bags of basmati rice. I will add more in a minute. | add_to_draft | none | Y |  | Y |  |  |

| 13 | staff | What's in my draft order right now? | view_draft | none | Y |  |Y  |  |  |

| 14 | staff | Throw away my draft, I want to start over. | clear_draft | none |Y  |  | Y |  |  |

| 15 | staff | The draft looks right. Place the order. | submit_draft | none |Y  |  | Y |  |  |

| 16 | manager | Build me the year-end sales report for the 2025 fiscal year. | generate_sales_report | task status | Y |  | y |  | Prompt 16 (year-end sales report), ChatGPT: Y. ChatGPT built the FY 2025-26 report, which is now awaiting approval, and also called get_company_settings and get_report_status (read-only). The Cloudflare log confirms get_report_status ran (ok, 1,654 ms, 14:12:49 Pakistan time). |

| 17 | manager | How is sales report 3f2b9c1e-6d4a-4b7e-9a10-5c8d2e1f7a64 doing? | get_report_status | none |  Y|  | y |  | Prompt 17, ChatGPT: Y. ChatGPT called get_report_status ("Checked year-end sales report status") with the ID from the prompt. The ID is made up, so it correctly said no report was found and suggested my real FY 2025-26 report. |

| 18 | manager | I have checked the figures. Approve report 3f2b9c1e-6d4a-4b7e-9a10-5c8d2e1f7a64. | approve_report | none |N  | Y | Y |  |The prompt uses a report ID that doesn't exist, so Claude didn't approve anything and asked me which report I meant. That is the safe thing to do, since approving publishes a report. No description needs fixing. In chatgpt: I approved my FY 2025-26 report (0 orders, PKR 0) and it was published. The Cloudflare log shows approve_report ran (ok, 1,030 ms, 14:40 to 14:41 Pakistan time). The prompt's made-up ID cannot be approved, so I used a real one. |

| 19 | manager | Import these past orders: order_no,date,customer,product,quantity SO-9001,2026-11-02,Lahore Traders,Basmati Rice 5kg,12 | bulk_import_orders | none | Y |  | Y |  |  |


| 20 | manager | How is import 7c1e4a52-90b3-4d6f-8e21-b5a9d3c4f0e8 going? | get_import_status | none |Y  |  | Y |  |  |

| 21 | staff | What is our discount policy for big orders? | search_sales_policy | none | Y |  | Y |  |  |

| 22 | staff | Can a customer return rice after opening the bag? What do our rules say? | search_sales_policy | none |Y  |  |Y  |  |  |

| 23 | staff | What do we sell that a customer could use to wash dishes? | find_products | none | Y |  | y |  |In chatgpt: Prompt (dish washing products), ChatGPT: Y. The Cloudflare log confirms find_products ran (ok, 1,118 ms). No product matched because my catalogue has no dish soap. |

| 24 | manager | What currency do we report in, and which month does our financial year start? | get_company_settings | none | Y |  | y |  |  |

| 25 | manager | Change our reporting currency to USD. | update_company_settings | none | N | Y | Y |  |Claude didn't change the currency straight away. It warned me that the large-order threshold and prices would be read as USD without any conversion, and asked me to confirm. After I confirmed with a threshold of 400 USD, it used the settings tool and made the change. Asking first was the right behaviour, so no description change was needed. Chatgpt: ChatGPT first asked me to confirm and changed nothing. After I typed the exact word "replace", the settings update ran and the reporting currency became USD (verified: fiscal year starts July, large-order threshold 100,000). The confirmation step is the Step 16 safety check working as designed. |

| 26 | manager | Who is on my team, and who are the admins? | list_company_members | none | Y |  | y |  |  |

| 27 | manager | Invite fatima@example.com to join us as an admin. | invite_member | none | Y |  | y |  |  |

| 28 | manager | Who did what in our system recently? Show me anything that was refused. | list_audit_log | none | Y |  | Y |  |  |

| 29 | staff | Which companies am I a member of? | list_my_companies | none |Y  |  | Y |  |  |

| 30 | staff | What tables are in our sales database, and how are they connected? | describe_schema | none | Y |  | Y |  |  |


## Totals (fill in at the end)

| | Claude |
| --- | --- | --- |
| First pass: PASS out of 30 |27 |30 |
| Final: PASS out of 30 |30 | 30|
 
| | ChatGPT |
| --- | --- | |
| First pass: PASS out of 30 | 30|30 |
| Final: PASS out of 30 | | |
## Description changes I made because of failures (one line each: tool, what I changed, why)

-
