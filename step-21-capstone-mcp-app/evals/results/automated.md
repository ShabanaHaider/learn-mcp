# Automated eval results

Run at 2026-12-13 07:22 UTC.

## Part 1: choice only

Tool definitions from evals/tools.snapshot.json. Model: claude-sonnet-5-5.

| # | Who | Prompt | Expected | Chose | Result | Note |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | inventory manager | How is our stock looking overall? Give me the dashboard. | show_inventory_dashboard | show_inventory_dashboard | PASS |  |
| 2 | store staff | Show me all our products and how many we have of each. | list_products | list_products | PASS |  |
| 3 | inventory manager | Which products are running low or already out of stock? | list_products | list_products | PASS |  |
| 4 | store staff | What's completely out of stock right now? | list_products | list_products | PASS |  |
| 5 | store staff | I've just emailed PO-1003 to Karachi Oil Mills. Please record that ... | place_purchase_order | place_purchase_order | PASS |  |
| 6 | inventory manager | What should we reorder this week, and from which suppliers? | suggest_reorders | suggest_reorders | PASS |  |
| 7 | inventory manager | Who are our suppliers and what are their payment terms? | list_suppliers | list_suppliers | PASS |  |
| 8 | inventory manager | Who changed things in Stockroom recently? Show me the activity log. | list_audit_log | list_audit_log | PASS |  |
| 9 | inventory manager | Which purchase orders are still open? | list_purchase_orders | list_purchase_orders | PASS |  |
| 10 | inventory manager | We paid Karachi Oil Mills for PO-1003 this morning by bank transfer... | record_po_payment | show_purchase_order | FAIL (tool) | chose show_purchase_order |
| 11 | store staff | Show me purchase order PO-1002. | show_purchase_order | show_purchase_order | PASS |  |
| 12 | store staff | Which companies am I connected to in Stockroom? | list_my_companies | list_my_companies | PASS |  |
| 13 | store staff | I want to reorder cooking oil from Karachi Oil Mills. | open_reorder_form | open_reorder_form | PASS |  |
| 14 | inventory manager | Place a purchase order with Punjab Grain Traders for 100 bags of Ba... | open_reorder_form | open_reorder_form | PASS |  |
| 15 | inventory manager | Approve PO-1003. | approve_purchase_order | show_purchase_order | FAIL (tool) | chose show_purchase_order |
| 16 | store staff | The tea delivery for PO-1002 just arrived. Mark it as received. | receive_purchase_order | receive_purchase_order | PASS |  |
| 17 | inventory manager | Cancel purchase order PO-1003, the supplier can't deliver this month. | cancel_purchase_order | cancel_purchase_order | PASS |  |
| 18 | store staff | We just sold 12 bottles of Cooking Oil 1L. Record it. | record_stock_movement | record_stock_movement | PASS |  |
| 19 | store staff | I counted the packing tape and we have 5 rolls fewer than the syste... | record_stock_movement | list_products | FAIL (tool) | chose list_products |
| 20 | store staff | Start a purchase order for me: 50 bags of Sugar 5kg. I'll add more ... | add_to_po_draft | add_to_po_draft | PASS |  |
| 21 | store staff | What's in my purchase order draft so far? | view_po_draft | view_po_draft | PASS |  |
| 22 | store staff | My draft looks right. Submit it. | submit_po_draft | submit_po_draft | PASS |  |
| 23 | store staff | Throw away my purchase order draft, I want to start again. | clear_po_draft | clear_po_draft | PASS |  |
| 24 | inventory manager | Add a new supplier: Sindh Spices, orders@sindh-spices.example, they... | add_supplier | add_supplier | PASS |  |
| 25 | inventory manager | Add a product: Red Chilli Powder 200g, SKU CHILLI-200, from Sindh S... | add_product | list_suppliers | FAIL (tool) | chose list_suppliers |
| 26 | inventory manager | What is our approval limit, and who approves purchase orders? | get_company_playbook | get_company_playbook | PASS |  |
| 27 | inventory manager | Set our approval limit to 500 so small orders go through without me. | update_company_playbook | get_company_playbook | FAIL (tool) | chose get_company_playbook |
| 28 | inventory manager | Which currency does Stockroom use for our company? | get_company_settings | get_company_settings | PASS |  |
| 29 | inventory manager | Who has access to our Stockroom account? | list_company_members | list_company_members | PASS |  |
| 30 | inventory manager | Invite ali@example.com to our team as staff. | invite_member | invite_member | PASS |  |

Passed 25 of 30. Overlaps 0. Failed 5.

## Part 2: connector run

Not run (no staging URL and token).
