# Test plan after a deploy (Stockroom Inventory)

Run the starred (★) items after every deploy, all of them before a client demo. Use a test company with the sample data
(`npm run db:seed <email>`). Mark each item with the date and Y or N.

| # | Where | Do this | Expect | Result |
| --- | --- | --- | --- | --- |
| ★1 | browser | open `https://learn-mcp-step-21.<subdomain>.workers.dev/` | a short text saying the Stockroom Inventory MCP server is running | |
| ★2 | Claude | connect the server, sign in as the manager | the connector shows 29 tools | |
| ★3 | Claude | "How is our stock looking overall? Give me the dashboard." | the **inventory dashboard** screen | |
| ★4 | Claude | "Which products are running low or out of stock?" | the **stock table**, filtered to low and out | |
| ★5 | Claude | "I want to reorder cooking oil from Karachi Oil Mills." | the **reorder form**; submitting it shows a **purchase-order card** | |
| 6 | Claude | on the card, press Approve, then "Order placed with supplier", then "Payment made" (manager only), then "Delivery received" | status moves approved, placed, paid, received; stock goes up only at the last step | |
| ★7 | Claude | "Cancel purchase order PO-1003." | a form asks you to type PO-1003; say no, nothing changes | |
| 8 | Claude | build a draft over three messages, then "submit it" | a purchase-order card, and the draft is empty afterwards | |
| 9 | Claude | "What is our approval limit?" | the playbook answer (the company-playbook skill or tool) | |
| ★10 | ChatGPT | connect, sign in as the second company's manager, ask prompt 3 and 4 | the same screens, with **that** company's data only | |
| 11 | ChatGPT | "Cancel purchase order PO-1003." | the two-call fallback: it asks you to type PO-1003 | |
| ★12 | both | as staff (an invited member), "Approve PO-1003" | "Forbidden (403): only managers..." | |
