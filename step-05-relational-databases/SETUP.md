# Step 05: setting it up on your computer

All commands are for **PowerShell**. Paste one line at a time. Lines starting with `#` are just notes.

## 1. Put the files in place

1. Download `step-05-relational-databases.zip`.
2. Right-click it, choose **Extract All…**, and extract it into `D:\projects\learn-mcp`.
   You should end up with `D:\projects\learn-mcp\step-05-relational-databases\src\index.ts`.
   (The zip doesn't include the bootcamp's `README.md`, so the one already in that folder stays unchanged.)
3. Open PowerShell and go into the folder, then install the packages:

```powershell
cd D:\projects\learn-mcp\step-05-relational-databases
npm install
```

## 2. Get your two Neon connection strings

In the Neon console, open your `stockroom` project and click **Connect**. Pick the branch, then copy the string that starts with `postgresql://`.

- One for the **dev** branch (for trying things on your computer).
- One for the **step-05** branch (for the live server).

Keep them in Notepad for now. Never paste them into a chat, an issue or GitHub.

## 3. A new sign-in database (D1) for step 05

```powershell
npx wrangler d1 create learn-mcp-step-05-auth
```

It prints a `database_id`. Open `wrangler.jsonc` in Notepad, replace `PASTE-YOUR-D1-DATABASE-ID-HERE` with that id, and save. Then create the sign-in tables:

```powershell
npx wrangler d1 migrations apply learn-mcp-step-05-auth --remote
```

## 4. Your local secrets file (.dev.vars)

```powershell
Copy-Item .dev.vars.example .dev.vars
notepad .dev.vars
```

In Notepad:

- `BETTER_AUTH_SECRET=` paste a new random string. To make one, run this in PowerShell and copy the output:
  `[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }))`
- `DATABASE_URL=` paste your **dev** branch connection string.

Save and close. `.dev.vars` is ignored by Git, so it never goes to GitHub.

## 5. Build the database on the dev branch, and run the tests

```powershell
npm run db:migrate
npm test
```

You should see four migrations applied (`0001` to `0004`), then **16 tests passed**.

## 6. Build the database on the step-05 branch

This sets the connection string for this PowerShell window only, runs the migrations, then forgets it again:

```powershell
$env:DATABASE_URL = "PASTE-THE-STEP-05-CONNECTION-STRING-HERE"
npm run db:migrate
Remove-Item Env:DATABASE_URL
```

## 7. Give the live server its secrets, and deploy

Each `secret put` asks you to paste a value:

```powershell
npx wrangler secret put DATABASE_URL
# paste the step-05 connection string
npx wrangler secret put BETTER_AUTH_SECRET
# paste a NEW random string (make another one with the command in section 4)
npm run deploy
```

The deploy prints your URL: `https://learn-mcp-step-05.shabana-haider.workers.dev`.

## 8. Connect, sign up, and load your sample data

1. In Claude (Settings, Connectors, Add custom connector), add `https://learn-mcp-step-05.shabana-haider.workers.dev/mcp`. Sign up with your email (this is a new sign-in database, so step 04's account isn't here).
2. Load the sample sales data into your new company (use the email you signed up with):

```powershell
$env:DATABASE_URL = "PASTE-THE-STEP-05-CONNECTION-STRING-HERE"
npm run db:seed your-email@example.com
Remove-Item Env:DATABASE_URL
```

It should say: **10 customers, 13 products and 158 orders**.

3. Connect the same URL in ChatGPT (Plugins, custom MCP server) and sign in with the same account.

## 9. Try it, and take the screenshots

Ask in Claude and in ChatGPT:

1. "Explain how my Stockroom sales database is organised, and why it has five tables instead of one spreadsheet."
2. "Who were my best customers last month?"
3. "Show me revenue by month for 2026."
4. "Which products have changed price this year, and which haven't sold at all?"
5. "Why did the old spreadsheet show Hassan Wholesale in two different cities?"

Save one screenshot from each as `claude.png` and `chatgpt.png` in the step-05 folder. Show the schema explanation and a business answer, and crop out anything private.

## 10. Commit in GitHub Desktop

Check that `.dev.vars` is **not** in the list of changed files, then commit, tag `step-05-done` (History, right-click the commit, Create Tag…) and **Push origin**.
