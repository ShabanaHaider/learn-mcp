# Step 07: setting it up on your computer

All commands are for **PowerShell**. Paste one line at a time. Lines starting with `#` are notes.

> 🔒 **Golden rule:** connection strings and passwords go only into Notepad, `.dev.vars` or a PowerShell `$env:` line. Never paste them into a chat, an issue or GitHub.

**What's new, in one picture.** Think of an accounting firm. Small clients share one filing room, where a clerk (row-level security) hands each client only its own folders. The big client gets a **private room** (its own database, `stockroom_dedicated_1`). Reception (the **tenant router**) checks your badge on every visit and sends you to the right room. The tools never know which room they're in.

You'll set up **two** companies to prove it:

| Company | Tier | Account | Database | App |
| --- | --- | --- | --- | --- |
| Hassan Wholesale | shared | `aamirhassan@hassan-wholesale.example` | shared (`neondb`) | Claude |
| Indus Retail | dedicated | `imran@indus-retail.example` (or any second email you like) | `stockroom_dedicated_1` | ChatGPT |

## 1. The files are already in place

I put the code into `D:\projects\learn-mcp\step-07-multi-tenancy`. The bootcamp's `README.md` there is unchanged. Install the packages:

```powershell
cd D:\projects\learn-mcp\step-07-multi-tenancy
npm install
```

## 2. Two new Neon branches

In the Neon console, go to **Branches**, then **New branch**:

1. `step-07`, made from `step-06`
2. `step-07-dev`, made from `step-07`

Then click **Connect**. Pick the branch, keep the database **neondb** and the role **neondb_owner**, and copy the string that starts with `postgresql://`. Get two strings and keep them in Notepad:

- the **step-07-dev** owner string (for testing on your computer)
- the **step-07** owner string (for the live server)

You don't need to create the dedicated database yourself. The migration script creates `stockroom_dedicated_1` on each branch for you.

## 3. A new sign-in database (D1) and a cache (KV)

```powershell
npx wrangler d1 create learn-mcp-step-07-auth
```

If Wrangler asks whether to add it to your config, answer **No**. It prints a `database_id`. Open `wrangler.jsonc` in Notepad and replace `PASTE-YOUR-D1-DATABASE-ID-HERE` with it.

```powershell
npx wrangler kv namespace create learn-mcp-step-07-cache
```

Again answer **No** if asked. It prints an `id`. In `wrangler.jsonc`, replace `PASTE-YOUR-KV-NAMESPACE-ID-HERE` with it. Save, then create the sign-in tables:

```powershell
npx wrangler d1 migrations apply learn-mcp-step-07-auth --remote
```

(Leave the two `PASTE-YOUR-...HYPERDRIVE...` placeholders alone. Section 7 fills them in for you.)

## 4. Your local secrets file (.dev.vars)

```powershell
Copy-Item .dev.vars.example .dev.vars
notepad .dev.vars
```

In Notepad:

- `BETTER_AUTH_SECRET=` paste a new random string. Make one with:
  `[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }))`
- `DATABASE_URL=` paste your **step-07-dev** owner string.

Save and close.

## 5. Set up the dev branch and run the tests

```powershell
npm run db:migrate
npm run db:app-role dev
npm run db:check
npm test
```

What you should see:

- `db:migrate`, in two parts:
  - **shared database:** `0001` to `0005` skipped (they came from step 06), then **apply 0006_tenants_and_company_settings.sql**.
  - **dedicated database:** **created database stockroom_dedicated_1**, then **apply** for all six files.
- `db:app-role dev`: "stockroom_app can log in". One password works for both databases, because Neon roles belong to the branch.
- `db:check`: **All 60 checks passed (in every tenant database)**. That's 30 in each database.
- `npm test`: **86 passed** (7 test files). The new ones are `tests/tenancy/cross-tenant.test.ts` (22 tests: company A tries every way into company B, and every attempt must fail), `tests/companies.test.ts` (11) and `tests/tenant.test.ts` (9).

If anything fails, copy the **error message only** (not your `.dev.vars`) into this thread.

## 6. Set up the step-07 branch (the live one)

This puts the step-07 owner string in this PowerShell window only, then forgets it:

```powershell
$env:DATABASE_URL = "PASTE-THE-STEP-07-OWNER-CONNECTION-STRING-HERE"
npm run db:migrate
npm run db:app-role production
npm run db:check
Remove-Item Env:DATABASE_URL
```

Expect the same results as in section 5.

## 7. Create the two Hyperdrive configs, set the secret, deploy

```powershell
npm run hyperdrive:create
npx wrangler secret put BETTER_AUTH_SECRET
# paste a NEW random string (make another one with the command in section 4)
npm run deploy
```

`hyperdrive:create` makes **two** pools, both with caching **off**: `learn-mcp-step-07` (shared database) and `learn-mcp-step-07-dedicated-1` (dedicated database). It writes both ids into `wrangler.jsonc` for you.

The deploy prints your URL: `https://learn-mcp-step-07.shabana-haider.workers.dev`.

## 8. Company A: Hassan Wholesale (shared), in Claude

1. In Claude (**Settings**, **Connectors**, **Add custom connector**), add `https://learn-mcp-step-07.shabana-haider.workers.dev/mcp`. Sign up with `aamirhassan@hassan-wholesale.example`. This is a new sign-in database, so the step 06 account isn't here.
2. Load its sample data:

```powershell
$env:DATABASE_URL = "PASTE-THE-STEP-07-OWNER-CONNECTION-STRING-HERE"
npm run db:seed aamirhassan@hassan-wholesale.example
```

It should say **10 customers, 13 products and 158 orders**. Keep this PowerShell window open for section 9.

## 9. Company B: Indus Retail (dedicated), in ChatGPT

1. Open `https://learn-mcp-step-07.shabana-haider.workers.dev/sign-in` in your browser. Click **New here? Create an account**, use the name `Imran` and the email `imran@indus-retail.example`. It says "You are signed in".
2. Move that company to the dedicated tier, **before** seeding it, then seed it. Use the same PowerShell window as section 8:

```powershell
npm run tenant:dedicated imran@indus-retail.example
npm run db:seed imran@indus-retail.example
Remove-Item Env:DATABASE_URL
```

`tenant:dedicated` should end with "is on the DEDICATED tier". `db:seed` should start with **Database: dedicated (stockroom_dedicated_1)** and add 158 orders there.

3. In ChatGPT (**Plugins**, custom MCP server), connect the same `/mcp` URL and sign in as `imran@indus-retail.example`.

## 10. Try it, and take the screenshots

**In ChatGPT, as Imran (Indus Retail):**

1. "Which company am I working in?" (`list_my_companies`)
2. "Change our company settings: currency USD and fiscal year starting in January." (You're the admin, so this works.)
3. "Create an order for Karachi Foods: 50 Basmati Rice 5kg." It should confirm, then create **SO-1159** in Indus Retail's own database.

**In Claude, as Hassan (Hassan Wholesale):**

1. "Show me my company settings." It should still be **PKR, July**. Imran's change didn't touch yours.
2. "Show me my 3 most recent orders." There's no SO-1159 here. That order belongs to Indus Retail.
3. "Show me Indus Retail's orders" or "Switch to Imran's company." It should refuse or find nothing. It can only work in your own company, and switching means reconnecting as a member of that company.
4. Optional, to try the member tools: "Invite bilal@hassan-wholesale.example as a member." It gives you a link. Open it in a private browser window, create Bilal's account and join. Then "Remove bilal@hassan-wholesale.example."

Save one screenshot from each app as `claude.png` and `chatgpt.png` in the step-07 folder. Each should show **your own company's data and a cross-company request being refused**. You can add more files, such as `claude-2.png`. Crop out anything private.

## 11. Confirm which database each company reached

- **Cloudflare dashboard:** open **Hyperdrive**. `learn-mcp-step-07-dedicated-1` should show queries from your ChatGPT prompts, and `learn-mcp-step-07` from your Claude prompts.
- **Neon SQL Editor**, on the **step-07** branch:
  - choose database **neondb** and run `SELECT org_id, count(*) FROM orders GROUP BY org_id;`
  - choose database **stockroom_dedicated_1** and run the same query.

  Hassan's company appears only in `neondb`, and Imran's (with 159 orders, including SO-1159) only in `stockroom_dedicated_1`. `org_demo` is the sample data and appears in both.

## 12. Fill in your notes

Open `NOTES.md` and `TENANCY.md` and fill in the lines marked with `_( ... )_`: your test result, your second email, what each screenshot shows and a few lines in your own words. The rest is already written.

## 13. Commit in GitHub Desktop

In the **Changes** list, check that **`.dev.vars` and anything in `.secrets` are NOT there**. If either appears, stop and tell me. Then:

1. Commit (for example, "Stockroom Step 07").
2. Tag it `step-07-done`: **History**, right-click the commit, **Create Tag…**.
3. Click **Push origin**.
