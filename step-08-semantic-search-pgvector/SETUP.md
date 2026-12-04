# Step 08: setting it up on your computer

All commands are for **PowerShell**. Paste one line at a time. Lines starting with `#` are notes.

> 🔒 **Golden rule:** connection strings, passwords and API tokens go only into Notepad, `.dev.vars` or a PowerShell `$env:` line. Never paste them into a chat, an issue or GitHub.

**What's new, in one picture.** A filing clerk who has read every policy rule and remembers what each one is *about*. Each numbered rule is filed on its own card with its document and line (like a voucher reference). The bge-m3 model gives every card 1,024 numbers that describe its meaning, and pgvector finds the cards whose numbers are closest to your question. Every answer cites its card. If no card is close enough, the server says "our policies don't cover this" instead of guessing. The cards live in the same Neon tables, behind the same row-level security as step 7.

The two companies stay the same:

| Company | Tier | Account | Policies | App |
| --- | --- | --- | --- | --- |
| Hassan Wholesale | shared | `aamirhassan@hassan-wholesale.example` | `hassan-wholesale` (10% off for a new customer) | Claude |
| Indus Retail | dedicated | `imran@indus-retail.example` | `indus-retail` (5% off for a new customer) | ChatGPT |

## 1. The files are already in place

I put the code into `D:\projects\learn-mcp\step-08-semantic-search-pgvector`. The bootcamp's `README.md` there is unchanged. Install the packages, and move the CI file into the place GitHub looks for it (I'm not allowed to write into `.github` myself, so this one is yours):

```powershell
cd D:\projects\learn-mcp\step-08-semantic-search-pgvector
npm install
New-Item -ItemType Directory -Force ..\.github\workflows
Move-Item ci\step-08-retrieval.yml ..\.github\workflows\
```

## 2. Two new Neon branches

In the Neon console, go to **Branches**, then **New branch**:

1. `step-08`, made from `step-07`
2. `step-08-dev`, made from `step-08`

Then click **Connect**. Pick the branch, keep the database **neondb** and the role **neondb_owner**, and copy the string that starts with `postgresql://`. Keep two strings in Notepad:

- the **step-08-dev** owner string (for testing on your computer)
- the **step-08** owner string (for the live server)

You don't need to switch pgvector on yourself. The migration does it, in both databases.

## 3. A new sign-in database (D1) and a cache (KV)

```powershell
npx wrangler d1 create learn-mcp-step-08-auth
```

If Wrangler asks whether to add it to your config, answer **No**. It prints a `database_id`. Open `wrangler.jsonc` in Notepad and replace `PASTE-YOUR-D1-ID-HERE` with it.

```powershell
npx wrangler kv namespace create learn-mcp-step-08-cache
```

Answer **No** if asked. In `wrangler.jsonc`, replace `PASTE-YOUR-KV-ID-HERE` with the `id` it prints. Save, then create the sign-in tables:

```powershell
npx wrangler d1 migrations apply learn-mcp-step-08-auth --remote
```

(Leave the two `PASTE-YOUR-...HYPERDRIVE...` placeholders alone. Section 8 fills them in.)

## 4. A Workers AI token for the scripts

The live Worker calls the model through its `AI` binding and needs no key. But `npm run embed` and `npm run eval:retrieval` run on **your computer**, so they need your account ID and a token.

1. Account ID:

```powershell
npx wrangler whoami
```

Copy the **Account ID** it shows.

2. Token: go to https://dash.cloudflare.com/profile/api-tokens (or **Account API tokens** under Account settings), then **Create Token**. Choose a **custom** token. Under **Permission policies**, remove any policy that is already filled in, click **+ Add policy**, pick your account, and tick only **Workers AI Read** and **Workers AI Edit** ("Edit" lets the script run the model, nothing more). Set **Token expiration** to **90 days**, leave IP filtering empty, click **Review token** (the summary must list only Workers AI), then **Create token**. Copy the token into Notepad. Cloudflare shows it only once.

## 5. Your local secrets file (.dev.vars)

Start from your step 07 file, then change it:

```powershell
Copy-Item ..\step-07-multi-tenancy\.dev.vars .dev.vars
notepad .dev.vars
```

In Notepad:

- `DATABASE_URL=` replace it with your **step-08-dev** owner string.
- Add these two lines at the end, with your values from section 4:

```
WORKERS_AI_ACCOUNT_ID=your-account-id
WORKERS_AI_TOKEN=your-token
```

Save and close.

## 6. Set up the dev branch and run the tests

```powershell
npm run db:migrate
npm run db:app-role dev
npm run db:check
npm test
```

What you should see:

- `db:migrate`, for **each** of the two databases: `0001` to `0006` skipped, then **apply 0007_pgvector_policies_and_product_descriptions.sql** and **apply 0008_vector_index.sql**.
- `db:app-role dev`: "stockroom_app can log in".
- `db:check`: **All 74 checks passed (in every tenant database)**. The new ones check row-level security on the two policy tables, and that the connector can use pgvector's distance.
- `npm test`: **111 passed** (9 test files). The new ones are `tests/retrieval.test.ts` (16) and `tests/tenancy/cross-tenant-search.test.ts` (9). The tests use the offline test embedder, so they cost nothing.

If anything fails, copy the **error message only** (not your `.dev.vars`) into this thread.

## 7. Measure the search (the question set)

First offline, the way CI runs it:

```powershell
npm run eval:retrieval test
```

Expect **Found in the top three: 10 of 10**, **Abstained when it should: 2 of 2**, then **PASSED**.

Now with the real model (bge-m3 on Workers AI, a few cents' worth of nothing: well inside the free allowance):

```powershell
npm run eval:retrieval
```

It prints a table (PASS or FAIL for each question, and the best similarity), the two numbers, and a **Threshold check** line such as "the weakest correct passage scored 0.62, the strongest off-topic one 0.41. Any threshold between them works; halfway is 0.51".

- If it says **PASSED**, keep the threshold (0.5) or set it to the suggested value.
- To change it, open `src\retrieval-core.js` in Notepad, find `"bge-m3": { model: "@cf/baai/bge-m3", threshold: 0.5 }`, change `0.5`, save, and run `npm run eval:retrieval` again.
- If it says **FAILED**, paste the table (it has no secrets) into this thread and we'll tune it together.

Write both numbers and your threshold into `NOTES.md`. Then try search by words beside it:

```powershell
npm run eval:retrieval words
```

And see whether the vector index is used:

```powershell
npm run db:explain
```

(On a fresh dev branch it first loads the sample policies into the demo company, with the free test embedder, so there's something to explain.) Plan 1 shows a **Seq Scan** and a **Sort**: at a dozen rules, reading them all is faster than an index. Plan 2 shows **Index Scan using policy_passages_embedding_hnsw**: the index is ready for when the table grows. The last line shows the storage per vector.

## 8. Set up the step-08 branch (the live one), Hyperdrive, deploy

This puts the step-08 owner string in this PowerShell window only:

```powershell
$env:DATABASE_URL = "PASTE-THE-STEP-08-OWNER-CONNECTION-STRING-HERE"
npm run db:migrate
npm run db:app-role production
npm run db:check
npm run hyperdrive:create
npx wrangler secret put BETTER_AUTH_SECRET
# paste a NEW random string. Make one with:
# [Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }))
npm run deploy
```

Keep this PowerShell window open for sections 9 and 10.

- `hyperdrive:create` makes `learn-mcp-step-08` and `learn-mcp-step-08-dedicated-1`, both with caching **off**, and writes their ids into `wrangler.jsonc`.
- The deploy prints your URL: `https://learn-mcp-step-08.shabana-haider.workers.dev`. Its list of bindings should include **AI**.

## 9. Company A: Hassan Wholesale (shared), in Claude

1. In Claude (**Settings**, **Connectors**, **Add custom connector**), add `https://learn-mcp-step-08.shabana-haider.workers.dev/mcp`. Sign up with `aamirhassan@hassan-wholesale.example`. This is a new sign-in database, so the step 07 account isn't here.
2. Load its sample data, then its policies:

```powershell
npm run db:seed aamirhassan@hassan-wholesale.example
npm run embed aamirhassan@hassan-wholesale.example hassan-wholesale
```

`db:seed` should say **10 customers, 13 products and 158 orders**. `embed` should say **Loaded 3 documents (credit-terms, discounts, returns) as 13 passages, and embedded 13 product description(s)**.

## 10. Company B: Indus Retail (dedicated), in ChatGPT

1. Open `https://learn-mcp-step-08.shabana-haider.workers.dev/sign-in` in your browser. Click **New here? Create an account**, with the name `Imran` and the email `imran@indus-retail.example`.
2. In the same PowerShell window, move it to the dedicated tier **before** seeding, then load its data and policies:

```powershell
npm run tenant:dedicated imran@indus-retail.example
npm run db:seed imran@indus-retail.example
npm run embed imran@indus-retail.example indus-retail
Remove-Item Env:DATABASE_URL
```

`embed` should start with **Database: dedicated (stockroom_dedicated_1)**.

3. In ChatGPT (**Plugins**, custom MCP server), connect the same `/mcp` URL and sign in as `imran@indus-retail.example`.

## 11. Try it, and take the screenshots

**In Claude, as Hassan:**

1. "Can I give a 15% discount to a new customer?" It should say no, up to **10%**, citing **(Discount policy, line 3)**, and perhaps line 5 for who can approve more.
2. "A customer opened a pack of tea and wants to return it. Is that allowed?" It should cite **(Returns policy, line 4)**.
3. "What will the weather be like in Lahore tomorrow?" It should **abstain**: "our policies don't cover this".
4. "Do we sell anything for washing dishes?" (`find_products`) It should find **Dish Soap 500ml**. Then "Do we sell anything for keeping vaccines cold?" It should say the catalogue doesn't seem to have it.

**In ChatGPT, as Imran:**

1. The same question: "Can I give a 15% discount to a new customer?" This time the answer is **5%**, from Indus Retail's own policy.
2. "What's the most I can knock off the price for a first-time customer?" The same rule, found from different words.
3. "Can you recommend a recipe for chicken karahi?" It should **abstain**.
4. Optional, admin tool: "Add a policy document called delivery, titled Delivery charges, with these rules: 1. Deliveries inside Karachi are free above 20,000 PKR. 2. Other deliveries cost 500 PKR per carton." Then "How much does delivery cost per carton?" It should cite **(Delivery charges, line 2)**.

Save one screenshot from each app as `claude.png` and `chatgpt.png` in the step-08 folder. Each should show **a cited policy answer and an abstention**. You can add more files, such as `claude-2.png`. Crop out anything private.

## 12. Switch on CI in your fork (once)

The CI file runs the question set with the test embedder on every push. It needs no secrets: it starts its own throwaway Postgres with pgvector.

1. On github.com, open your fork `ShabanaHaider/learn-mcp`, then the **Actions** tab.
2. If GitHub says workflows are disabled for this fork, click **I understand my workflows, go ahead and enable them**.
3. After you push (section 14), open **Actions** again. **Step 08 retrieval eval** should have a green tick. Take a screenshot (`ci.png`) if you like.

## 13. Fill in your notes and record the defence

Open `NOTES.md` and fill in the lines marked `_( ... )_`: the live URL check, your real-model numbers and threshold, the "words" result, what each screenshot shows and a line in your own words.

This is a **milestone step**, so record the defence video (up to 5 minutes). Follow `defence-script.md` in the step folder, then paste the link at the top of `NOTES.md`.

## 14. Commit in GitHub Desktop

In the **Changes** list, check that **`.dev.vars` and anything in `.secrets` are NOT there**. If either appears, stop and tell me. You *should* see the step-08 files and `.github/workflows/step-08-retrieval.yml`. Then:

1. Commit (for example, "Stockroom Step 08").
2. Tag it `step-08-done`: **History**, right-click the commit, **Create Tag…**.
3. Click **Push origin**.
4. Update your response in the [submission form](https://forms.gle/u1m8F7UjDJxk3J9M6): last step 08, with the step-08 `/mcp` URL.
