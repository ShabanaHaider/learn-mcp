# Step 06: setting it up on your computer

All commands are for **PowerShell**. Paste one line at a time. Lines starting with `#` are just notes.

> 🔒 **Golden rule:** connection strings and passwords go only into Notepad, `.dev.vars` or a PowerShell `$env:` line. Never paste them into a chat, an issue or GitHub. In this step two scripts handle the new password for you, so you never even see it.

**What's new, in one picture.** Step 05's server held the Neon owner password and logged in as the owner, who can see every company's rows. Step 06's server holds **no** password. It goes through **Hyperdrive** (Cloudflare's connection pool) and logs in as **`stockroom_app`**, a limited role that the database itself keeps inside one company. Think of the owner as the chief accountant with keys to every client's files, and `stockroom_app` as a junior clerk who is only ever handed one client's folder at a time.

## 1. The files are already in place

I put the code straight into `D:\projects\learn-mcp\step-06-neon-production` (the bootcamp's `README.md` there is unchanged). Install the packages:

```powershell
cd D:\projects\learn-mcp\step-06-neon-production
npm install
```

## 2. Your Neon branches and two connection strings

You should already have made `step-06` (from `step-05`) and `step-06-dev` (from `step-06`) in the Neon console. If not, do that first (**Branches**, **New branch**).

Then, in the Neon console, click **Connect**. Pick the branch, keep the role as **neondb_owner**, and copy the string that starts with `postgresql://`. Get two:

- the **step-06-dev** owner string (for testing on your computer)
- the **step-06** owner string (for the live server)

Keep them in Notepad for now.

## 3. A new sign-in database (D1) for step 06

```powershell
npx wrangler d1 create learn-mcp-step-06-auth
```

If Wrangler asks whether to add it to your config, answer **No**. It prints a `database_id`. Open `wrangler.jsonc` in Notepad, replace `PASTE-YOUR-D1-DATABASE-ID-HERE` with that id, and save. Then create the sign-in tables:

```powershell
npx wrangler d1 migrations apply learn-mcp-step-06-auth --remote
```

## 4. Your local secrets file (.dev.vars)

```powershell
Copy-Item .dev.vars.example .dev.vars
notepad .dev.vars
```

In Notepad:

- `BETTER_AUTH_SECRET=` paste a new random string. Make one with:
  `[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }))`
- `DATABASE_URL=` paste your **step-06-dev** owner string.

Save and close.

## 5. Set up the dev branch and run the tests

```powershell
npm run db:migrate
npm run db:app-role dev
npm run db:check
npm test
```

What you should see:

- `db:migrate`: `0001` to `0004` skipped (already there from step 05), then **apply 0005_roles_and_row_level_security.sql**.
- `db:app-role dev`: "stockroom_app can log in, and its connection string is saved in .secrets/app-dev.url". That file is the junior clerk's key. Git ignores the `.secrets` folder.
- `db:check`: **All 23 checks passed**, and the owner shows `BYPASSRLS: true`.
- `npm test`: **44 tests passed** (4 test files).

If anything fails, copy the **error message only** (not your `.dev.vars`) into this thread.

## 6. Plant three bugs and watch the tests catch them

The step asks you to prove the safety net works. For each bug: plant it, run `npm test`, write down what failed, then undo it and run `npm test` again (44 passed).

**Bug 1: a query that forgets the company.** Open `src\sales.ts` in Notepad. Use **Edit > Replace** (Ctrl+H):

- Find: `` WHERE o.org_id = $1 AND ${IN_PERIOD}`, `` (with the backtick and comma at the end, there is only one)
- Replace with: `` WHERE $1::text IS NOT NULL AND ${IN_PERIOD}`, ``

Save, run `npm test`. Expect **1 failed** ("every answer_business_question query"). Notice that the tools themselves still answered correctly: the database's row-level security saved them. Undo the change (replace it back), save, run `npm test` again.

**Bug 2: a policy that doesn't check writes.** In the Neon console, open the **SQL Editor**, choose the **step-06-dev** branch (top of the editor, double-check it!), and run:

```sql
ALTER POLICY orders_tenant ON orders WITH CHECK (true);
```

Run `npm test`. Expect **2 failed** (the role check, and "can't insert a row for Hassan's company"). Then put it back in the SQL Editor:

```sql
ALTER POLICY orders_tenant ON orders WITH CHECK (org_id = current_setting('app.tenant_id', true));
```

**Bug 3: a query outside forTenant.** Open `src\index.ts` in Notepad and make two replacements:

- Find `import { forTenant, type Row } from "./db";` and replace with `import { forTenant, withDb, type Row } from "./db";`
- Find `const page = await forTenant(who, (db) =>` and replace with `const page = await withDb((db) =>`

Save, run `npm test`. Expect **5 failed**: with no company set, the database showed Hassan none of his own orders. It "failed closed", which is safe, but still a bug. Undo both replacements, save, run `npm test` again.

Write the number of failed tests you saw into the table at the end of `NOTES.md` (the "Planted bugs" section).

## 7. Set up the step-06 branch (the live one)

This puts the step-06 owner string in this PowerShell window only, sets up the branch, then forgets it:

```powershell
$env:DATABASE_URL = "PASTE-THE-STEP-06-OWNER-CONNECTION-STRING-HERE"
npm run db:migrate
npm run db:app-role production
npm run db:check
Remove-Item Env:DATABASE_URL
```

Expect the same results as in section 5 (apply 0005, the key saved in `.secrets/app-production.url`, all 23 checks passed).

## 8. Create Hyperdrive, set the secret, deploy

```powershell
npm run hyperdrive:create
npx wrangler secret put BETTER_AUTH_SECRET
# paste a NEW random string (make another one with the command in section 4)
npm run deploy
```

`hyperdrive:create` creates the pool with caching **off** and writes its id into `wrangler.jsonc` for you. You don't need a `DATABASE_URL` secret any more: that's the point.

The deploy prints your URL: `https://learn-mcp-step-06.shabana-haider.workers.dev`.

## 9. Connect, sign up, and load your sample data

1. In Claude (Settings, Connectors, Add custom connector), add `https://learn-mcp-step-06.shabana-haider.workers.dev/mcp`. Sign up with `aamirhassan@hassan-wholesale.example` (this is a new sign-in database, so step 05's account isn't here).
2. Load the sample data into your new company:

```powershell
$env:DATABASE_URL = "PASTE-THE-STEP-06-OWNER-CONNECTION-STRING-HERE"
npm run db:seed aamirhassan@hassan-wholesale.example
Remove-Item Env:DATABASE_URL
```

It should say: **10 customers, 13 products and 158 orders**.

3. Connect the same URL in ChatGPT (Plugins, custom MCP server) and sign in with the same account.

## 10. Try it, and take the screenshots

Ask in Claude and in ChatGPT:

1. "Show me my 5 most recent orders."
2. "Show me the next page."
3. "List Hassan Wholesale's orders in November 2026."
4. "Give me my sales by month for 2026, and my top 5 products."
5. "Create an order for Hassan Wholesale: 3 Basmati Rice 5kg and 2 Green Tea 100g." (It should ask you to confirm, then reply with an order number such as SO-1159.)
6. "Create an order for Quetta Grocers: 1 Gold Bar." (It should say the product doesn't exist and list the real ones. Nothing is saved.)

Save one screenshot from each app as `claude.png` and `chatgpt.png` in the step-06 folder, showing **paging through orders and creating an order**. You can add more files (for example `claude-2.png`) if one picture isn't enough. Crop out anything private.

## 11. Confirm the requests went through Hyperdrive

```powershell
npx wrangler hyperdrive list
npx wrangler secret list
```

- `hyperdrive list` shows `learn-mcp-step-06`, the user `stockroom_app`, your step-06 host, and caching disabled.
- `secret list` shows only `BETTER_AUTH_SECRET`: the Worker has no database password, so Hyperdrive is its only way in.
- In the Cloudflare dashboard, open **Hyperdrive**, click **learn-mcp-step-06**, then **Metrics**: you should see queries from the prompts you just tried.

## 12. Commit in GitHub Desktop

In the **Changes** list, check that **`.dev.vars` and anything in `.secrets` are NOT there**. If either appears, stop and tell me. Then commit, tag `step-06-done` (History, right-click the commit, Create Tag…) and **Push origin**.
