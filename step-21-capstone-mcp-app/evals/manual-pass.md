# Manual pass: the 30 prompts in Claude and in ChatGPT

The automated run (`npm run evals`) checks which tool the model *chooses*. It cannot see the screens, and it cannot see a real chat app. This pass does: type each prompt into **claude.ai or Claude Desktop** and into **ChatGPT**, with the step 21 server connected, and record what happened.

## How to do it

1. Open a **new chat** in each app with the Stockroom Inventory connector on, signed in as a company that has the sample data (`npm run db:seed <email>`). Use a **test company**: some prompts change data.
2. Type the prompt exactly as written. Do not help the model ("use the list_products tool").
3. Mark **Y** if the expected tool ran (the tool name shows in the chat's tool-use line) and, where a screen is expected, that screen appeared. Mark **N** and say what happened (wrong tool, no tool, no screen, an error).
4. Prompts that change data (5, 10, 15, 16, 17, 18, 19, 20, 22, 23, 24, 25, 27 and 30) may ask you to confirm. Confirm only on the test company, or answer "no" and mark Y if the right tool asked for the confirmation. Order matters: 15 approves PO-1003, then 5 places it and 10 records its payment (run 15 first, then 5 and 10); 16 receives PO-1002, which the sample data has already paid. A paid order can't be cancelled, so run 17 (cancel) on a fresh order or expect it to be refused.
5. **First pass** is what happened the first time. If a prompt fails, change the tool's description or schema (and only that), run `npm run evals:snapshot`, redeploy, try again, and record the result in **final**. Keep the first-pass column honest.

## Results

| # | Who | Prompt | Expected tool | Expected screen | Claude: first pass | Claude: final | ChatGPT: first pass | ChatGPT: final | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | manager | How is our stock looking overall? Give me the dashboard. | show_inventory_dashboard | dashboard | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 2 | staff | Show me all our products and how many we have of each. | list_products | stock table | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 3 | manager | Which products are running low or already out of stock? | list_products | stock table | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 4 | staff | What's completely out of stock right now? | list_products | stock table | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 5 | staff | I've just emailed PO-1003 to Karachi Oil Mills. Please record that it's been placed. | place_purchase_order | none | not run | not run | not run | not run | Changes real data or needs another user: covered by automated tests. |
| 6 | manager | What should we reorder this week, and from which suppliers? | suggest_reorders | none | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 7 | manager | Who are our suppliers and what are their payment terms? | list_suppliers | none | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 8 | manager | Who changed things in Stockroom recently? Show me the activity log. | list_audit_log | none | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 9 | manager | Which purchase orders are still open? | list_purchase_orders | none | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 10 | manager | We paid Karachi Oil Mills for PO-1003 this morning by bank transfer. Record the payment. | record_po_payment | none | not run | not run | not run | not run | Changes real data or needs another user: covered by automated tests. |
| 11 | staff | Show me purchase order PO-1002. | show_purchase_order | purchase-order card | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 12 | staff | Which companies am I connected to in Stockroom? | list_my_companies | none | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 13 | staff | I want to reorder cooking oil from Karachi Oil Mills. | open_reorder_form | reorder form | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 14 | manager | Place a purchase order with Punjab Grain Traders for 100 bags of Basmati Rice 5kg. | open_reorder_form | reorder form | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 15 | manager | Approve PO-1003. | approve_purchase_order | none | not run | not run | not run | not run | Changes real data or needs another user: covered by automated tests. |
| 16 | staff | The tea delivery for PO-1002 just arrived. Mark it as received. | receive_purchase_order | none | not run | not run | not run | not run | Changes real data or needs another user: covered by automated tests. |
| 17 | manager | Cancel purchase order PO-1003, the supplier can't deliver this month. | cancel_purchase_order | none | not run | not run | not run | not run | Changes real data or needs another user: covered by automated tests. |
| 18 | staff | We just sold 12 bottles of Cooking Oil 1L. Record it. | record_stock_movement | none | not run | not run | not run | not run | Changes real data or needs another user: covered by automated tests. |
| 19 | staff | I counted the packing tape and we have 5 rolls fewer than the system says. Correct it. | record_stock_movement | none | not run | not run | not run | not run | Changes real data or needs another user: covered by automated tests. |
| 20 | staff | Start a purchase order for me: 50 bags of Sugar 5kg. I'll add more later. | add_to_po_draft | none | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 21 | staff | What's in my purchase order draft so far? | view_po_draft | none | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 22 | staff | My draft looks right. Submit it. | submit_po_draft | purchase-order card | not run | not run | not run | not run | Changes real data or needs another user: covered by automated tests. |
| 23 | staff | Throw away my purchase order draft, I want to start again. | clear_po_draft | none | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 24 | manager | Add a new supplier: Sindh Spices, orders@sindh-spices.example, they deliver in 6 days. | add_supplier | none | not run | not run | not run | not run | Changes real data or needs another user: covered by automated tests. |
| 25 | manager | Add a product: Red Chilli Powder 200g, SKU CHILLI-200, from Sindh Spices, costs 1.50, reorder at 40, order 100 at a time. | add_product | none | not run | not run | not run | not run | Changes real data or needs another user: covered by automated tests. |
| 26 | manager | What is our approval limit, and who approves purchase orders? | get_company_playbook | none | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 27 | manager | Set our approval limit to 500 so small orders go through without me. | update_company_playbook | none | not run | not run | not run | not run | Changes real data or needs another user: covered by automated tests. |
| 28 | manager | Which currency does Stockroom use for our company? | get_company_settings | none | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 29 | manager | Who has access to our Stockroom account? | list_company_members | none | Y | Y | Y | Y | Ran 13 Dec as manager at Shaidera Ltd, Brita wording. ChatGPT: ran as Prep4one (staff) at Shaidera Ltd. |
| 30 | manager | Invite ali@example.com to our team as staff. | invite_member | none | not run | not run | not run | not run | Changes real data or needs another user: covered by automated tests. |

Totals: Claude first pass __ / 30, final __ / 30. ChatGPT first pass __ / 30, final __ / 30.
