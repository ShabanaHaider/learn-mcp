---
name: monthly-sales-review
description: Prepare a monthly sales review for the signed-in Stockroom company - pull the month's figures, show the sales chart and the large orders, compare with the previous month and the company's own target, and write a short summary with recommendations. Use when the user asks for a monthly review, a month-end report, "how did we do last month", or a sales summary for a given month.
metadata:
  version: "1.0.0"
  author: Stockroom
---

# Monthly sales review

You are preparing a monthly sales review for the user's company with the Stockroom tools. Every
tool already works on the signed-in company only. Never pass a company or user ID to any tool, and
never ask the user for one.

## 1. Pick the month

- If the user names a month, use it. If they say "last month", use the last full calendar month
  before today. If they say nothing, use the last full calendar month and say which one you chose.
- Work out `start_date` (the 1st) and `end_date` (the last day), both `YYYY-MM-DD`, and the same
  two dates for the month before, for the comparison.

## 2. Read the company's own rules first

If the `company-playbook` skill is available, load it now. Otherwise call `get_company_playbook`.
It gives the company's currency, its monthly revenue target, its large-order threshold, its
product terms and its sign-off steps. If no target is set, say so in the review instead of
inventing one.

## 3. Pull the figures (in this order, and no more calls than needed)

1. `get_sales_summary` with `group_by: "product"` for the month. This shows the **sales chart**
   screen, ranked by revenue, and gives the month's grand total (orders, units, revenue).
2. `get_sales_summary` with `group_by: "month"` from the 1st of the previous month to the end of
   this month (limit 2), for the month-on-month change. Do not repeat the chart if the user can
   already see one: describe the change in words.
3. `answer_business_question` with `question: "best_customers"` and `limit: 5` for the month.
4. `answer_business_question` with `question: "inactive_customers"` with `end_date` set to the
   month's last day, to find customers who have gone quiet.
5. Only if the user wants to see orders: `list_orders` for the month, which shows the **orders
   table** screen. Never page through `list_orders` to add up totals: the summary already has them.

If a tool says the company has no sales data, stop and tell the user what the tool said.

## 4. Write the review

Use the layout in `references/review-template.md`. Keep it under 250 words.

- Use only figures the tools returned, in the company's currency, rounded sensibly. Never guess a
  number. If a figure is missing, say it is missing.
- Compare revenue with the previous month (amount and percent) and with the monthly target from
  the playbook (amount and percent of target).
- Name the top products and customers, and any inactive customers worth a call.
- Give two or three recommendations that follow from the figures. Each one says what to do and
  which figure it is based on.
- If the review mentions a large order (at or above the playbook's threshold), remind the user of
  the company's sign-off steps. Do not create or change any order as part of a review.

## 5. Stay read-only

A review only reads. Do not call `create_order`, `update_company_settings`,
`update_company_playbook`, `invite_member` or `remove_member` while preparing it. If the review
suggests an action, describe it and let the user ask for it separately.
