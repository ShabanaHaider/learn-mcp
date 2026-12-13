# CLIENT.md: Stockroom Inventory for a UK Amazon FBA seller (home and kitchen water filtration)

The client is my own former business, so the discovery notes are first-hand. I played the client; the FDE questions are the ones in section 1.

## 1. Discovery notes (interview, 2026-12-12)

**The business.** Shaidera Ltd, a one-person UK limited company, selling home-and-kitchen water filtration on Amazon (FBA) through its own Amazon store, **Universal Ware**. The owner did everything: choosing products, buying, moving stock from the supplier to a prep centre and on to Amazon, the purchase records, cash and bank, and the accounts and tax returns for Companies House and HMRC.

**Products (about 26 lines), bought in GBP:**

| Line | Variants | Purchase cost each |
| --- | --- | --- |
| Brita water pitchers | 2 models (Danali, Tahoe) × 2 sizes (6 and 10 cup) × 3 colours (blue, grey, white) = 12 lines | £45 to £60, by model and size |
| Prime water bottles with built-in filter | 4 sizes (20, 26, 32, 36 oz) × 3 colours = 12 lines | £15 to £18 |
| Elite replacement filters | for bottles, for pitchers | £8 to £10 |

Stock held: about 300 to 400 units of each line at a time, worth tens of thousands of pounds in total.

**Supplier.** One supplier only: Brita, bought direct (not through distributors) for bulk discounts and a higher margin. Brita charges VAT on each invoice, which the business claims back on its return.

**How stock moves.** Brita delivers to the prep centre in about **10 days**; the prep centre (**Prep4one**) packs for Amazon and ships to an Amazon warehouse in about **6 days**. So from ordering to stock that can sell: about **16 days**.

**How a reorder was triggered.** Amazon emails a restock reminder when a product falls to its restock level, usually about **20 units**, lower for fast sellers.

**The problem this shows.** A reminder at 20 units comes far too late when the next stock takes 16 days to become sellable: a product selling 5 a day runs out after 4 days and stays out for 12. Each product needs its **own** reorder point based on its sales and the 16-day lead time, and the owner needs to see what is **already on order** so nothing is ordered twice.

**Seasons.** Big orders were placed before summer (people drink more water) and before Christmas (parties, higher sales).

**What went wrong most often: over-ordering.** Buying a large quantity to get Brita's bulk discount, then selling less than expected. The extra stock cost storage fees at the prep centre and at Amazon, and the worst case: stock older than **90 days** in Amazon's warehouse became aged inventory, and if it was not removed in time Amazon sold it off at auction for throw-away prices. The discount was lost many times over.

**Who approves:** the owner did everything alone, set the Amazon selling prices and made every buying decision at the time, without a formal approval step. **Assumption for this project:** the business grows and hires a part-time virtual assistant (VA) to place top-up orders. The owner then wants to approve any order above **£2,000** personally (a typical discount-sized order); smaller top-ups go through automatically. In Stockroom this is the playbook's approval limit, set to 2,000 GBP.

**Who may see costs.** The owner keeps Brita's invoices. The prep centre only ever receives the delivery note, with products and quantities but no prices, and that must stay true in any new system. So a staff login (the prep centre, or a future VA) sees stock, orders and deliveries, but never a unit cost, an order total or the value of stock.

Questions asked: What do you sell and how much stock do you hold? Who supplies it and how long does it take? How do you know when to reorder? How do you place orders? What goes wrong? Who may order without asking you?

## 2. Proposal (one page)

**Problem.** Stock decisions for 26 product lines depend on Amazon's late reminders and the owner's memory. Ordering too late means stock-outs and lost Amazon ranking; ordering too much for a discount means storage fees, aged stock after 90 days and forced auctions.

**What Stockroom Inventory delivers, inside Claude or ChatGPT:**
- every product with stock on hand, stock on order and a status (ok, low, out), on a **stock table** and a **dashboard**;
- a **reorder point per product** instead of one fixed 20-unit reminder: version 1 starts with values worked out from typical daily sales and Brita's 16-day lead time (pitchers 60, bottles 80, filters 100), to be tuned from real sales;
- **reorder suggestions** that count what is already on order, so nothing is ordered twice;
- **purchase orders to Brita** from a reorder form, or built over several messages, each going through the real steps: approved, placed with Brita, paid, then received, with the expected delivery date counted from the day it was placed;
- an **approval limit**: orders under it are approved automatically, larger ones (the big discount orders) wait for the owner;
- the company **playbook** holds the owner's own buying rules, which the reorder review follows, for example "stock on hand plus stock on order plus the new order must not exceed 60 days of expected sales, even for a discount" and "order for summer by mid-April and for Christmas by mid-October";
- receiving a delivery adds it to stock; sales and corrections are recorded as stock movements, so every number has a history;
- staff logins (Prep4one, to confirm that Brita's deliveries arrived, and a future VA) may order and receive but not approve, add products or change settings, and **never see costs, totals or stock value**: they work from what a delivery note shows; an activity log shows who did what.

**Out of scope (version 1).**
- Stock in more than one place (Brita's warehouse, the prep centre and Amazon tracked separately): version 2.
- Sales orders for Universal Ware's Amazon sales (sales order received, payment received, delivery made): version 2. Version 1 records each sale as stock going out.
- Importing sales or stock levels from Amazon Seller Central automatically: version 2; sales are recorded by chat for now.
- Profit per product (selling price minus unit cost, Amazon referral and FBA fees, prep-centre and storage costs): version 2. Version 1 records what each unit costs and shows the value of stock on hand at cost; selling prices and Amazon fees come with the Seller Central import.
- Days of cover per product (calculated from the last weeks of sales), so the 60-day buying rule becomes a check the app enforces; in version 1 the rule is in the playbook and Claude applies it, asking for expected sales.
- An aged-stock alert (units close to 90 days in Amazon's warehouse) and storage-fee estimates: version 2. Version 1 prevents the cause, over-ordering, through the approval limit and the playbook rules.
- Sending the order to Brita by email; VAT, bookkeeping and tax returns (they stay in the accounting process); prices in Stockroom are costs before VAT.

**Timeline.** One week: load the 26 products and Brita's terms, set reorder points and the approval limit, one hour of training; two weeks of support.

## 3. Price

- **Setup:** £150 one-time (products, supplier, reorder points, training).
- **Monthly:** £39 per company, including support and small changes.
- **Costs behind it:** Cloudflare about USD 5 a month for the whole server; Neon free for a pilot, then usage-based (roughly USD 15 to 25 a month shared by all client companies). Spread across clients, the running cost per company is a pound or two a month. The price pays for the setup and support, and is small next to one stock-out in peak season: 4 days out of stock on a £20 bottle selling 10 a day loses about £800 of sales.

## 4. Demo notes (12 to 13 December 2026)

- Shown: the dashboard, the low-stock table, the weekly reorder review, approving, placing, paying and receiving a Brita order, the prep centre (Prep4one, staff) receiving a delivery in ChatGPT without seeing prices, and a second company seeing none of Shaidera Ltd's data.
- **Client feedback:** (draft, reword in your own words) The order card and dashboard are clear. Three things had to change: (1) the prep centre must never see what I pay Brita, because in real life they only get the delivery note, not the invoice; (2) "Mark delivery received" straight after approval was wrong, because an order is first placed with Brita, then paid, and only then delivered; (3) the button words should be plain English.
- **Changes made after the demo:** (1) costs, totals and stock value are hidden from staff in every tool and widget; (2) two new steps, "Order placed with supplier" (staff or manager) and "Payment made" (manager only), with a database migration, and a delivery can only be received after payment; (3) buttons renamed to "Approve order", "Order placed with supplier", "Payment made" and "Delivery received". Sales orders from Universal Ware, days of cover and profit per product are listed for version 2.

## 5. Acceptance tests (in the client's words)

| # | The client's test | How it is checked | Result (date) |
| --- | --- | --- | --- |
| 1 | "When I ask what's running low, I see it on one screen, before Amazon emails me." | "Which products are running low or out of stock?" → the stock table, low and out only, using each product's own reorder point | Passed 13 Dec 2026 (Claude): dashboard shows 1 out of stock and 5 low on one screen (`claude_3.png`) |
| 2 | "It doesn't tell me to reorder something that is already on its way from Brita, so I don't end up with double stock." | Create an order for an out-of-stock product → it disappears from `suggest_reorders` | Passed 13 Dec 2026 (Claude): Prime 32oz Blue (out) and Grey (low) were not suggested because 300 and 250 are on order in PO-1003 (`claude_3.png`) |
| 3 | "A big discount order can't go through without my approval." | Limit 2,000 GBP: the VA (staff) orders £1,500 → approved automatically; £5,000 → waits; "Approve PO-…" as the VA is refused | Passed 13 Dec 2026 (Claude): PO-1003 (9,350 GBP) waited for Shaidera's approval before it could be placed; the £39,800 suggestion is flagged as above the 2,000 GBP limit (`claude_3.png`) |
| 4 | "When Brita's delivery arrives, the stock goes up by itself." | Approve, mark as placed, record the payment, then receive → stock on hand rises by the ordered quantity; receiving before payment is refused | Passed 13 Dec 2026: PO-1002 approved, placed, paid, then received by Prep4one; stock +160 and status Received (`chatgpt-2.png`) |
| 5 | "Another seller using Stockroom can never see my products or my costs." | Sign in to a second company (on the live server: Prep4one's own company, chosen at sign-in) → none of Shaidera Ltd's products, suppliers or orders | Passed 13 Dec 2026 (ChatGPT): 0 products, PO-1002 not found (`chatgpt-isolation.png`) |
| 6 | "My prep centre can confirm a delivery, but never sees what I pay Brita." | The owner places and pays PO-1002; then as Prep4one (staff): show PO-1002 and receive it → quantities and status shown, no unit cost, total or stock value anywhere | Passed 13 Dec 2026 (ChatGPT, signed in as Prep4one staff): PO-1002 shown with quantities only, delivery recorded, stock +160 (`chatgpt.png`, `chatgpt-2.png`); a second receive was refused (`chatgpt-3.png`) |
