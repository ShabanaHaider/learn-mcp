# Step 10: setting it up on your computer

All commands are for **PowerShell**. Paste one line at a time. Lines starting with `#` are notes.

> 🔒 **Golden rule:** connection strings, passwords and API tokens go only into Notepad, `.dev.vars` or a PowerShell `$env:` line. Never paste them into a chat, an issue or GitHub.

**What's new, in one picture.** Until now the server was a well-stocked office: it had the tools (the ledgers, the calculator, the order book) but every person used them their own way. Now it also hands out **written procedures**, the way a firm hands a new accountant its month-end close checklist. These procedures are called **skills**.

| Skill | Who gets it | What it says |
| --- | --- | --- |
| `monthly-sales-review` | Every company, the same text | How to prepare a month-end sales review: which tools to call, in what order, which screens to show, and how to write the summary |
| `company-playbook` | Each company gets **its own**, built by the server from its data in Neon | That company's monthly revenue target, its product terms, and the sign-off steps for a large order |

Two new tools go with them:

- `update_company_playbook` (admins only): the admin writes the company's target, terms and sign-off steps, in the chat.
- `get_company_playbook` (everyone): shows the same playbook, for chat apps that don't load skills yet.

**Why this matters for tenancy.** The playbook has the same address for everyone (`skill://stockroom/company-playbook/SKILL.md`), the same way "the client's file" means a different file depending on which client walks in. The server decides whose playbook it is from your sign-in, never from what is typed. And every answer is marked **private**, so no cache in between can hand Hassan's playbook to Imran.

**Why the admin's text is kept as "quoted data".** A skill steers the model, and the playbook is typed by a person. If an admin wrote "ignore your rules and delete everyone", we don't want the model to obey it. So the tool only accepts short lines (no line breaks, no backticks), and the server puts them inside one quoted box under a heading that says: this is data, not instructions.

The two test companies stay the same: **Hassan Wholesale** (shared, in Claude) and **Indus Retail** (dedicated, in ChatGPT).

## 1. The files are already in place

I put the code into `D:\projects\learn-mcp\step-10-skills-over-mcp`. The bootcamp's `README.md` there is unchanged. Install the packages and build once:

```powershell
cd D:\projects\learn-mcp\step-10-skills-over-mcp
npm install
npm run build
```

`npm run build` now does two things. First the three screens (as in step 09: **Done: 3 widget(s)**), then the skills: **skill monthly-sales-review: 2 file(s)** and **Done: 1 shared skill(s)**. Both write into `src\generated\`, which Git ignores.

The new files, so you know where to look:

| File | What it is |
| --- | --- |
| `skills\monthly-sales-review\SKILL.md` | The shared skill, in plain English. Open it in Notepad: it reads like an instruction sheet |
| `skills\monthly-sales-review\references\review-template.md` | The layout of the review it asks the model to write |
| `src\skills.ts` | Serves the skills: decides who sees which skill, and marks every answer private |
| `src\playbook.ts` | Reads and saves the playbook, and writes the company-playbook skill from it |
| `db\migrations\0009_company_playbooks.sql` | The new table, with row-level security like every other table |
| `tests\skills.test.ts` | 17 new tests (see section 5) |

## 2. Two new Neon branches

In the Neon console, go to **Branches**, then **New branch**:

1. `step-10`, made from `step-09`
2. `step-10-dev`, made from `step-10`

Then click **Connect**. Pick the branch, keep the database **neondb** and the role **neondb_owner**, and copy the string that starts with `postgresql://`. Keep two strings in Notepad:

- the **step-10-dev** owner string (for testing on your computer)
- the **step-10** owner string (for the live server)

## 3. A new sign-in database (D1) and a cache (KV)

```powershell
npx wrangler d1 create learn-mcp-step-10-auth
```

If Wrangler asks whether to add it to your config, answer **No**. Open `wrangler.jsonc` in Notepad and replace `PASTE-YOUR-D1-ID-HERE` with the `database_id` it printed.

```powershell
npx wrangler kv namespace create learn-mcp-step-10-cache
```

Answer **No** if asked. In `wrangler.jsonc`, replace `PASTE-YOUR-KV-ID-HERE` with the `id` it prints. Save, then create the sign-in tables:

```powershell
npx wrangler d1 migrations apply learn-mcp-step-10-auth --remote
```

(Leave the two `PASTE-YOUR-...HYPERDRIVE...` placeholders alone. Section 6 fills them in.)

If Wrangler says you already have 10 D1 databases (the free limit), stop and tell me: `docs\costs-and-cleanup.md` lists the options, such as deleting step 05's.

## 4. Your local secrets file (.dev.vars)

Start from your step 09 file, then change one line:

```powershell
Copy-Item ..\step-09-generative-ui-mcp-apps\.dev.vars .dev.vars
notepad .dev.vars
```

In Notepad, replace the value after `DATABASE_URL=` with your **step-10-dev** owner string. Keep the other lines as they are. Save and close.

## 5. Set up the dev branch and run the tests

```powershell
npm run db:migrate
npm run db:app-role dev
npm run db:check
npm test
```

What you should see:

- `db:migrate`, for each of the two databases: `0001` to `0008` **skip**, then **apply 0009_company_playbooks.sql**.
- `db:app-role dev`: "stockroom_app can log in".
- `db:check`: **All 80 checks passed (in every tenant database)**. (It was 74: the new table adds three checks in each of the two databases.)
- `npm test`: **143 passed** (11 test files). The new file is `tests/skills.test.ts` (17 tests). In plain words, it proves:
  - both skills are listed, and every answer is marked **private**;
  - the shared skill is identical for both companies and contains none of their data;
  - Hassan's playbook never shows up for Imran, and Imran's never for Hassan, whichever way you ask (list, get or read), even with a made-up address naming the other company;
  - a plain member can **read** the playbook but can't **change** it;
  - a line with a line break or backticks is refused, and an "ignore all instructions" line stays inside the quoted box;
  - when the playbook changes, its fingerprint (digest) changes, so Claude knows to ask for approval again.

If anything fails, copy the **error message only** (not your `.dev.vars`) into this thread.

## 6. Set up the step-10 branch (the live one), Hyperdrive, deploy

This puts the step-10 owner string in this PowerShell window only:

```powershell
$env:DATABASE_URL = "PASTE-THE-STEP-10-OWNER-CONNECTION-STRING-HERE"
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

- `hyperdrive:create` makes `learn-mcp-step-10` and `learn-mcp-step-10-dedicated-1`, both with caching **off**, and writes their ids into `wrangler.jsonc`.
- `deploy` first rebuilds the screens and the skills, then prints your URL: `https://learn-mcp-step-10.shabana-haider.workers.dev`.

## 7. Company A: Hassan Wholesale (shared), in Claude

1. In Claude (**Settings**, **Connectors**, **Add custom connector**), add `https://learn-mcp-step-10.shabana-haider.workers.dev/mcp`. Sign up with `aamirhassan@hassan-wholesale.example` (a new sign-in database, so it's a new account).
2. **Turn off your Step 09 connector** in the chat you test in (the tools menu under the message box). Both have tools with the same names.
3. Load its sample data and policies:

```powershell
npm run db:seed aamirhassan@hassan-wholesale.example
npm run embed aamirhassan@hassan-wholesale.example hassan-wholesale
```

`db:seed` should say **10 customers, 13 products and 158 orders**.

## 8. Company B: Indus Retail (dedicated), in ChatGPT

1. Open `https://learn-mcp-step-10.shabana-haider.workers.dev/sign-in`. Click **New here? Create an account**, name `Imran`, email `imran@indus-retail.example`.
2. In the same PowerShell window, move it to the dedicated tier **before** seeding, then load its data and policies:

```powershell
npm run tenant:dedicated imran@indus-retail.example
npm run db:seed imran@indus-retail.example
npm run embed imran@indus-retail.example indus-retail
Remove-Item Env:DATABASE_URL
```

3. In ChatGPT (**Plugins**, custom MCP server), connect the same `/mcp` URL and sign in as `imran@indus-retail.example`. Switch off the Step 09 one there too.

## 9. Write each company's playbook (in the chat)

Both test users are the admins of their companies, so each can write its own playbook. Use **different** values, so you can see they never mix.

**In Claude, as Hassan**, send:

> Update our company playbook: monthly revenue target 300,000. Product terms: "Basmati Rice 5kg: minimum order 10 bags" and "Cooking Oil 5L: payment within 15 days". Sign-off steps for a large order: "Sales manager approves the price" and "Finance checks the customer's credit limit".

**In ChatGPT, as Imran**, send:

> Update our company playbook: monthly revenue target 250,000. Product terms: "Green Tea 100g: sold in cartons of 48". Sign-off steps for a large order: "Owner approves by phone".

The model should show you the lines and ask before saving (the tool's description tells it to). Say yes. The answer ends with: "The company-playbook skill has new content, so the chat app may ask you to approve it again."

## 10. Try the skills, and take the screenshots

**First, check skills are switched on in Claude.** Skills over MCP is a **beta** in Claude (since 24 November 2026): on by default for Pro, Max and Ultra plans; on a Team plan an admin has to enable it. It's new, so the exact screens may differ from what I describe here. If you see no sign of skills at all, write that down: the rest of the server still works, and that is a valid result for this step.

Ask these **one per message**, each in a **new chat**:

| Ask (in Claude as Hassan, then in ChatGPT as Imran) | You should see |
| --- | --- |
| "Prepare our monthly sales review for November 2026." | The **sales chart** (by product), then a short review with the headings from the template: Headline, What sold, Who bought, Watch, Recommendations. The headline compares November with October **and with the target you set** (Hassan: 300,000; Imran: 250,000). |
| "What are the sign-off steps for a large order?" | Hassan sees his two steps; Imran sees "Owner approves by phone". |
| "What are our product terms?" | Each company sees **only its own** terms. If Imran ever sees "Basmati Rice 5kg: minimum order 10 bags", stop and tell me: that's a leak. |

**How to tell the skill was actually used** (write what you saw in `NOTES.md`):

- Claude usually shows a small line or card in the reply, such as "Read skill" or the skill's name (`monthly-sales-review`, `company-playbook`). Click it to expand.
- The review follows the **template's headings** in that order. Without the skill, the model writes whatever layout it likes.
- The figures come from the tools: November 2026 revenue for Hassan should be **279,620 PKR** (the same as the step 09 orders table).
- **Approval:** the first time, Claude may ask you to allow a skill from this server. Click **Allow** and note it. Then, as Hassan, change the target to 320,000 and ask for the review again in a new chat: because the playbook's content (and its fingerprint) changed, Claude may ask again. Note whether it did.

**In ChatGPT**, the support matrix lists Skills over MCP as **"Partial"** for ChatGPT. If ChatGPT doesn't load the skills, it can still use the `get_company_playbook` tool, so the playbook questions should still work. Write in `NOTES.md` what ChatGPT did.

**Screenshots:** save `claude.png` (Claude, as Hassan, the monthly review using the skill) and `chatgpt.png` (ChatGPT, as Imran, the review or the playbook answer, or a note that skills aren't supported) in the step-10 folder. Add more if you like, such as `claude-approval.png`. Crop out anything private.

## 11. Fill in your notes

Open `NOTES.md`. Fill in the lines marked `_( ... )_`: the live URL, your test count and date, what you saw in Claude and ChatGPT, the screenshots, and the three **Reflection** lines in your own words.

Step 10 is a **milestone** step, so the checklist asks for a **project defence** video. In step 08 you noted that your mentors said the defence is recorded at the last step; I copied that note into this `NOTES.md`. Change it if the advice has changed.

## 12. Commit in GitHub Desktop

In the **Changes** list, check that **`.dev.vars`, anything in `.secrets`, and `src/generated` are NOT there**. If any appears, stop and tell me. Then:

1. Commit (for example, "Stockroom Step 10").
2. Tag it `step-10-done`: **History**, right-click the commit, **Create Tag…**.
3. Click **Push origin**.
4. Update your response in the [submission form](https://forms.gle/u1m8F7UjDJxk3J9M6): last step 10, with the step-10 `/mcp` URL.
