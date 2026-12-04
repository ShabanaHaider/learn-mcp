# Step 09: setting it up on your computer

All commands are for **PowerShell**. Paste one line at a time. Lines starting with `#` are notes.

> 🔒 **Golden rule:** connection strings, passwords and API tokens go only into Notepad, `.dev.vars` or a PowerShell `$env:` line. Never paste them into a chat, an issue or GitHub.

**What's new, in one picture.** Until now the server answered like a clerk reading figures down the phone. Now it can hand over a printed report. When someone asks for orders, the chat shows a real **table** with Next and Previous buttons. When they ask how sales are going, it shows a **bar chart** they can regroup by month, product, customer or category. When they want to enter an order, it shows an **order form** with drop-down lists, a running total and a Confirm button. The model chooses which one to show from what was asked.

Each screen is a small web page the server keeps as a `ui://` "resource". The chat app opens it in a locked box (a sandbox), so the page can't reach anything except our server, and only through the chat app, with the person's own sign-in. So the table only ever shows the signed-in company's orders, just like the text answers did.

| Screen | Ask something like | Tool behind it |
| --- | --- | --- |
| Orders table | "Show me our orders from November 2026." | `list_orders` |
| Sales chart | "Chart our sales by month for 2026." | `get_sales_summary` |
| Order form | "I want to enter a new order." | `open_order_form` (new) |

The two test companies stay the same: **Hassan Wholesale** (shared, in Claude) and **Indus Retail** (dedicated, in ChatGPT).

## 1. The files are already in place

I put the code into `D:\projects\learn-mcp\step-09-generative-ui-mcp-apps`. The bootcamp's `README.md` there is unchanged. Install the packages (this now includes React and the MCP Apps library) and build the screens once:

```powershell
cd D:\projects\learn-mcp\step-09-generative-ui-mcp-apps
npm install
npm run build:widgets
```

`build:widgets` should print three lines, each about **620 KB (178 KB compressed)**, then **Done: 3 widget(s)**. It writes `src\generated\widgets.ts`. That file is build output: Git ignores it, and `npm run dev`, `npm test` and `npm run deploy` rebuild it for you every time.

## 2. Two new Neon branches

In the Neon console, go to **Branches**, then **New branch**:

1. `step-09`, made from `step-08`
2. `step-09-dev`, made from `step-09`

Then click **Connect**. Pick the branch, keep the database **neondb** and the role **neondb_owner**, and copy the string that starts with `postgresql://`. Keep two strings in Notepad:

- the **step-09-dev** owner string (for testing on your computer)
- the **step-09** owner string (for the live server)

This step adds **no new database tables**, so the migrations will all say "skip".

## 3. A new sign-in database (D1) and a cache (KV)

```powershell
npx wrangler d1 create learn-mcp-step-09-auth
```

If Wrangler asks whether to add it to your config, answer **No**. Open `wrangler.jsonc` in Notepad and replace `PASTE-YOUR-D1-ID-HERE` with the `database_id` it printed.

```powershell
npx wrangler kv namespace create learn-mcp-step-09-cache
```

Answer **No** if asked. In `wrangler.jsonc`, replace `PASTE-YOUR-KV-ID-HERE` with the `id` it prints. Save, then create the sign-in tables:

```powershell
npx wrangler d1 migrations apply learn-mcp-step-09-auth --remote
```

(Leave the two `PASTE-YOUR-...HYPERDRIVE...` placeholders alone. Section 6 fills them in.)

If Wrangler says you already have 10 D1 databases (the free limit), stop and tell me: `docs\costs-and-cleanup.md` lists the options, such as deleting step 05's.

## 4. Your local secrets file (.dev.vars)

Start from your step 08 file, then change one line:

```powershell
Copy-Item ..\step-08-semantic-search-pgvector\.dev.vars .dev.vars
notepad .dev.vars
```

In Notepad, replace the value after `DATABASE_URL=` with your **step-09-dev** owner string. Keep the two Workers AI lines as they are. Save and close.

## 5. Set up the dev branch and run the tests

```powershell
npm run db:migrate
npm run db:app-role dev
npm run db:check
npm test
```

What you should see:

- `db:migrate`, for each of the two databases: `0001` to `0008` **skipped** ("this database is up to date").
- `db:app-role dev`: "stockroom_app can log in".
- `db:check`: **All 74 checks passed (in every tenant database)**.
- `npm test`: first "built ... Done: 3 widget(s)", then **126 passed** (10 test files). The new file is `tests/widgets.test.ts` (15 tests): the tools point to their screens, the pages load nothing from the internet, the buttons' calls work, and company A's order form never shows company B's customer.

If anything fails, copy the **error message only** (not your `.dev.vars`) into this thread.

## 6. Set up the step-09 branch (the live one), Hyperdrive, deploy

This puts the step-09 owner string in this PowerShell window only:

```powershell
$env:DATABASE_URL = "PASTE-THE-STEP-09-OWNER-CONNECTION-STRING-HERE"
npm run db:migrate
npm run db:app-role production
npm run db:check
npm run hyperdrive:create
npx wrangler secret put BETTER_AUTH_SECRET
# paste a NEW random string. Make one with:
# [Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }))
npm run deploy
```

Keep this PowerShell window open for sections 7 and 8.

- `hyperdrive:create` makes `learn-mcp-step-09` and `learn-mcp-step-09-dedicated-1`, both with caching **off**, and writes their ids into `wrangler.jsonc`.
- `deploy` first rebuilds the screens, then prints your URL: `https://learn-mcp-step-09.shabana-haider.workers.dev`.

## 7. Company A: Hassan Wholesale (shared), in Claude

1. In Claude (**Settings**, **Connectors**, **Add custom connector**), add `https://learn-mcp-step-09.shabana-haider.workers.dev/mcp`. Sign up with `aamirhassan@hassan-wholesale.example` (a new sign-in database, so it's a new account).
2. **Turn off your Step 08 connector** in the chat you test in (the tools menu under the message box). Both have tools with the same names, and Step 08's have no screens.
3. Load its sample data and policies:

```powershell
npm run db:seed aamirhassan@hassan-wholesale.example
npm run embed aamirhassan@hassan-wholesale.example hassan-wholesale
```

`db:seed` should say **10 customers, 13 products and 158 orders**.

## 8. Company B: Indus Retail (dedicated), in ChatGPT

1. Open `https://learn-mcp-step-09.shabana-haider.workers.dev/sign-in`. Click **New here? Create an account**, name `Imran`, email `imran@indus-retail.example`.
2. In the same PowerShell window, move it to the dedicated tier **before** seeding, then load its data and policies:

```powershell
npm run tenant:dedicated imran@indus-retail.example
npm run db:seed imran@indus-retail.example
npm run embed imran@indus-retail.example indus-retail
Remove-Item Env:DATABASE_URL
```

3. In ChatGPT (**Plugins**, custom MCP server), connect the same `/mcp` URL and sign in as `imran@indus-retail.example`. Switch off the Step 08 one there too.

## 9. Try it, and take the screenshots

Ask these **one per message**, in a new chat each time if the model gets confused:

| Ask | You should see |
| --- | --- |
| "Show me our orders from November 2026." | The **orders table**. Click **Next →**: the next page appears inside the table, with no new chat message. |
| "Chart our sales by month for 2026." | The **sales chart**. Click **By product**: the bars change. Hover a bar for its share of the total. Click **Table** for the numbers. |
| "Who are our top five customers this year?" | The sales chart, by customer. |
| "I want to enter a new order." | The **order form**. Pick a customer and two products, then **Review order**, then **Confirm and create order**. It shows the new order number (SO-...). |
| "New order for Lahore Traders: 5 bags of Basmati Rice 5kg." | The order form, already filled in. |
| Then: "Show me my newest order." | The table, with the order you just made at the top. |

Check these too, and write what you notice in `NOTES.md` (the "Differences" section):

- **Theme:** switch Claude or ChatGPT between light and dark mode. The screens should follow.
- **Error:** in the order form, pick the same product twice. It should refuse with a clear message.
- **No mixing of companies:** Imran's form in ChatGPT must list only Indus Retail's customers.

**If a screen doesn't appear:** first check the Step 08 connector is off. In Claude Desktop, screens are cached: quit it fully (right-click its icon in the taskbar, **Quit**) and open it again. In ChatGPT, open the connector's settings and **Refresh** it so it sees the new tools.

Save one screenshot from each app as `claude.png` and `chatgpt.png` in the step-09 folder, each showing **a widget** (table, chart or form) in the chat. You can add more, such as `claude-form.png`. Crop out anything private.

## 10. Fill in your notes

Open `NOTES.md`. Fill in the lines marked `_( ... )_`: confirm the live URL, your test count and date, the differences you saw between Claude and ChatGPT, the screenshots, and the three **Reflection** lines in your own words. (Step 09 is not a milestone step, so there is no defence video this time.)

## 11. Commit in GitHub Desktop

In the **Changes** list, check that **`.dev.vars`, anything in `.secrets`, and `src/generated` are NOT there**. If any appears, stop and tell me. Then:

1. Commit (for example, "Stockroom Step 09").
2. Tag it `step-09-done`: **History**, right-click the commit, **Create Tag…**.
3. Click **Push origin**.
4. Update your response in the [submission form](https://forms.gle/u1m8F7UjDJxk3J9M6): last step 09, with the step-09 `/mcp` URL.
