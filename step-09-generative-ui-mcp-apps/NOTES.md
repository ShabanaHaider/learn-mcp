# Step 09 notes: generative UI with MCP Apps

**Live MCP URL:** https://learn-mcp-step-09.shabana-haider.workers.dev/mcp (deployed and working, 4 Dec 2026)
My live URL is the one address that both Claude and ChatGPT connect to. Each step has its own address, so earlier steps keep working while they're graded.Changing the code on my computer doesn't change what Claude sees. The live server only updates when I run npm run deploy, which is why the order form appeared in Claude only after I deployed.

## What this step does

Stockroom's staff found long text tables hard to read in a chat, so the server now shows **real screens** inside Claude and ChatGPT. They are built with React and the standard MCP Apps library (`@modelcontextprotocol/ext-apps`) only, with nothing ChatGPT-only (`window.openai`) or Claude-only, so one server works in both.

| Screen | Shown by the tool | What the person can do in it | Calls back to the server |
| --- | --- | --- | --- |
| Orders table | `list_orders` | Read the orders, see the count and value, page with Next / Previous | `list_orders` with the same filters and the next cursor |
| Sales chart | `get_sales_summary` | See revenue as bars, hover for the share of total, switch month / product / customer / category, switch to a table | `get_sales_summary` with the same period and a new grouping |
| Order form | `open_order_form` (new, read-only) | Pick a customer and products from the company's own lists, see an estimate, review, confirm | `create_order` when the person clicks **Confirm** |

- **How a tool gets a screen (lesson 20.3).** Each page is registered as a `ui://stockroom/<name>.html` resource with the MCP Apps type `text/html;profile=mcp-app` (`src/widgets.ts`). The tool points to it with `_meta.ui.resourceUri` (`registerAppTool` in `src/index.ts`). The chat app reads the page, shows it in a sandboxed frame, and passes it the tool's result.
- **Self-contained pages (lesson 20.6).** `npm run build:widgets` (`scripts/build-widgets.mjs`) bundles React, the MCP Apps library and our code with esbuild into one script inside each HTML page, so nothing is fetched from the internet. The resource declares an empty `csp` list. Each page is about 620 KB (about 178 KB compressed). I trimmed Zod's 50 languages to English only, which saved about 250 KB per page.
- **A text answer behind every screen (lesson 20.9).** Every tool still returns its short text answer. An app that shows no screens shows that text instead, and `open_order_form`'s text tells the model to ask for the details and call `create_order` itself.
- **Theme and size.** The widgets follow the host's light or dark theme, colours, fonts and safe-area padding, and the frame's height follows the content (`autoResize`).
- **Fixed screens (lesson 20.10).** The model picks one of three fixed screens and fills it with data. It never writes HTML. Composing a screen from approved parts comes in step 19.
- **The model is told quietly.** When the person pages, regroups or creates an order inside a widget, the widget calls `updateModelContext`, so the model knows what's on screen without a chat message (ignored by apps that don't support it).

## Tenant isolation

- The pages hold **no data** and their addresses name no company. Both companies get exactly the same page (tested).
- The data arrives only from tool calls. A widget's call goes through the chat app to `/mcp` **with the person's own token**, so it passes the same tenant check as the model's calls: `resolveTenant`, membership re-checked, `forTenant` with row-level security.
- No widget sends a company, a user or a price. `create_order` looks the names up again in the caller's company and charges list prices copied by the database.
- `tests/widgets.test.ts` (15 tests): company A's form never offers company B's customer (even when pre-filled with its name), a submission naming B's customer is refused and saves nothing, and an `org_id` argument is ignored.

## Tests

`npm test`: **126 passed** (10 test files) on my own computer (4 Dec 2026), against the step-09-dev branch. New: `tests/widgets.test.ts` (15). Changed: one step 07 test in `tests/tenancy/cross-tenant.test.ts` now expects the three `ui://` pages beside the settings resource, and checks that no address names a company.

## Prompts that pick each screen

| Ask | Expected screen |
| --- | --- |
| "Show me our orders from November 2026." | Orders table |
| "Which orders included basmati rice?" | Orders table (product filter) |
| "Chart our sales by month for 2026." | Sales chart, by month |
| "Who are our top five customers this year?" | Sales chart, by customer |
| "I want to enter a new order." | Order form |
| "New order for Lahore Traders: 5 bags of Basmati Rice 5kg." | Order form, pre-filled |

## Differences I noticed between Claude and ChatGPT

**ChatGPT (as Imran, imran2@indus-retail.example, Indus Retail, 2026-12-04):**

- **Orders table:** "Show me our orders from November 2026." showed the orders table widget: 11 matching orders worth PKR 279,620, newest first (SO-1158 to SO-1148), with Previous / Next buttons. Only Indus Retail's orders appeared.
- **Text under the widget:** ChatGPT also wrote its own summary under the widget (total revenue, units sold, a second plain table of the same 11 orders and "highlights"). So the same data appears twice. Claude doesn't: it writes a short summary of a few lines under the widget instead of repeating the table.
- **Order form:** "I want to enter a new order" opened the order form widget ("Indus Retail - New Sales Order"), with Indus Retail's own customers and products at list prices.
- **Orders saved through the form:** SO-1159 (Quetta Grocers, PKR 260) and SO-1160 (Lahore Traders, PKR 9,950) were both created in the order form: the form appeared, I reviewed the order and clicked Confirm, and the form showed the new order number. ChatGPT used the form for the Lahore Traders request where Claude, at first, saved the order directly.
- **Error state:** picking Red Lentils 1kg twice showed "Each product may appear only once: add the quantities together." and kept Review order disabled, so nothing could be saved (`chatgpt-form.png`).
- **Theme:** in dark mode the widgets' text and bar-chart colours switched to dark automatically.

**Claude (as Hassan, aamirhassan@hassan-wholesale.example, Hassan Wholesale, 2026-12-04):**

- **Orders table:** "Show me our orders from November 2026" showed the orders table widget (11 orders, PKR 279,620) inside a card labelled "Stockroom Step 09 · list_orders" with an **Unverified** badge (Claude marks every custom connector that isn't in its directory this way). Under it Claude wrote a short summary (biggest customer, largest order) rather than a second table.
- **Sales chart:** "Chart our sales by month for 2026" showed the sales chart widget: PKR 3,035,180 from 146 orders in 2026, October the best month (PKR 369,030) and May the weakest (PKR 156,860).
- **Order form, first try:** "New order for Lahore Traders: 5 bags of Basmati Rice 5kg." did **not** open the form. Claude called create_order directly and saved **SO-1159** (5 x PKR 1,990 = PKR 9,950) without letting me review it first. (In ChatGPT I had asked "I want to enter a new order", which gave no details, so it opened the form.) I tightened the descriptions of create_order and open_order_form so the model must always show the pre-filled form first and only save when the person clicks Confirm. Second try, in the same Claude chat: when I asked for the same Lahore Traders order again, Claude first asked whether I wanted a second, separate order; I answered "new order" and it saved **SO-1160** directly (PKR 9,950). Then "Open the order form for Lahore Traders with 5 bags of Basmati rice 5kg." opened the order form widget, pre-filled, and Claude said nothing is saved until I click Confirm. **After the fix:** I ran `npm run deploy` (4 Dec 2026), then in a **new** Claude chat typed "I want to enter a new order." and the order form widget (customer drop-down, product rows, Review order) appeared, without me naming the tool. Screenshot: `claude-form.png`.

**No mixing of companies (2026-12-04):** both companies were seeded from the same template, so up to SO-1158 their order books look identical. The proof is in the new orders, which differ:

| | Hassan Wholesale (Claude, as Hassan) | Indus Retail (ChatGPT, as Imran) |
| --- | --- | --- |
| Orders on 4 Dec 2026 | **SO-1159** Lahore Traders, PKR 9,950 | **SO-1159** Quetta Grocers, PKR 260, and **SO-1160** Lahore Traders, PKR 9,950 |

Each company numbers its own orders, so both have an SO-1159, but they are different orders. Hassan's SO-1159 (Lahore Traders) did not appear in Imran's list, and Imran's Quetta Grocers order did not appear in Hassan's.

## Screenshots

- `claude.png`: Claude, as Hassan (Hassan Wholesale): the orders table widget for November 2026 (11 orders, PKR 279,620) with Claude's short summary underneath.
- `chatgpt.png`: ChatGPT, as Imran (Indus Retail): the orders table widget for November 2026 (11 orders, PKR 279,620), with ChatGPT's own text summary underneath.
- `chatgpt-form.png`: ChatGPT, as Imran, dark mode: the order form widget refusing the same product twice.

## Reflection

- **What I learned:**  instead of just replying our messages the server now can handover a printed report of orders, sales and can take orders in form with drop down options, i have learned what happened when we order same product twice 
- **What was hard and how I got past it:**  keeping shared database customer seperate in claude and dedicated database customer in chatgpt was interesting and section 9 of testing was little bit hard but i tried by changing prompts and then things became clear 
- **What I will learn next on my own:**  i want to have full grip over the commands used in powershell and function of each command in depth 
