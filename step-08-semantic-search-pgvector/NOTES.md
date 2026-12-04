# Step 08 notes: search by meaning with pgvector

**Live MCP URL:** https://learn-mcp-step-08.shabana-haider.workers.dev/mcp (deployed and tested in Claude and ChatGPT on 3 December 2026)

**Defence video:** _( It has been confirmed from mentors of the FDE and Startup Founders Enterprise whatsapp group that defence video will be recorded in last step and lin will be provided only at the last stage )_

## What this step does

- **Migration `0007`**: switches on **pgvector** and adds `policy_documents` and `policy_passages` (`org_id`, `document_id`, `line`, `content`, `embedding vector(1024)`, `embedding_model`), with the company in every key and **forced row-level security** (USING and WITH CHECK on `app.tenant_id`), exactly like the step 06 tables. Products get a `description` and a `description_embedding`. It runs in **both** tenant databases.
- **Migration `0008`**: an **HNSW index** on the passages' embeddings (`vector_cosine_ops`).
- **Policies**: `policies/hassan-wholesale/` and `policies/indus-retail/`, three documents each (discounts, returns, credit terms) as numbered rules. Hassan allows **10%** off for a new customer, Indus only **5%**.
- **`npm run embed <email> <folder>`**: cuts each document into one passage per rule (with its line number), embeds them with `@cf/baai/bge-m3` (1,024 numbers, checked), and stores them for that company, in the database where the company lives. It also embeds the product descriptions.
- **New tools**:
  - `search_sales_policy` (read-only): up to three passages with document, title, line and similarity, or `abstained: true` with "the policies do not answer it".
  - `find_products` (read-only): products by what their description means.
  - `add_policy_document` (admins only): one passage per rule, embedded through the Worker's `AI` binding, replacing the old version in one transaction.
- **Test embedder** (`test-lexicon-v1`, in `src/retrieval-core.js`): not a model, a fixed word list. Tests and CI use it, so they need no network. Its numbers are never mixed with the real model's (`embedding_model` column).
- **Question set** `evals/retrieval.json`: twelve questions, six per company (five answerable, one off-topic). `npm run eval:retrieval` measures it; CI (`.github/workflows/step-08-retrieval.yml`) runs it with the test embedder on every push and fails if a number drops below `evals/pass-marks.json`.

## Neon branches

| Branch | Used for |
| --- | --- |
| `step-07` | Step 07's live server. Not touched by this step. |
| `step-08` | Step 08's live server (both databases, through two Hyperdrive configs). Made from `step-07`. |
| `step-08-dev` | `npm run dev`, `npm test` and `npm run eval:retrieval`. Made from `step-08`. |

## My two test companies

| Company | Tier | Account | Policies loaded | App |
| --- | --- | --- | --- | --- |
| Hassan Wholesale | shared | aamirhassan@hassan-wholesale.example | `hassan-wholesale` | Claude |
| Indus Retail | dedicated | imran2@indus-retail.example | `indus-retail` | ChatGPT |

## Tests

`npm test` on `step-08-dev`: **111 passed** (9 test files), confirmed on 3 December 2026. New: `tests/retrieval.test.ts` (16) and `tests/tenancy/cross-tenant-search.test.ts` (9).

## Retrieval results

| Run | Found in the top three | Abstained when it should | Threshold |
| --- | --- | --- | --- |
| Test embedder (`npm run eval:retrieval test`, as in CI) | 10 of 10 | 2 of 2 | 0.25 |
| Real model, bge-m3 (`npm run eval:retrieval`) | 10 of 10 | 2 of 2 | 0.5 |

**The threshold I chose and why:** with the real model, the weakest correct passage scored **0.597** and the strongest off-topic one **0.337**. I kept the threshold at **0.5**: it sits inside that gap with room on both sides, so every correct rule is cited and every off-topic question is refused.

**Search by words beside search by meaning** (`npm run eval:retrieval words`): search by words alone found **10 of 10** in its top three. Our policies have no product codes or SKUs, and search by meaning already finds every answer, so I did not add hybrid search. I would add it if Stockroom's documents started quoting codes (like "SKU-4471") that an embedding treats as noise.

## Index and cost

`npm run db:explain` shows that at about a dozen rules per company Postgres **doesn't use** the HNSW index: it reads the company's rows and sorts them, which is exact and faster at this size. With sequential scans switched off, the bare nearest-neighbour search does use `policy_passages_embedding_hnsw`, so the index is ready for when the table grows (tens of thousands of passages). One catch for later: the company filter is applied after the index scan, so with many companies the search could return fewer than three rows; pgvector 0.8's `hnsw.iterative_scan` fixes that.

- **Storage:** each vector is about **4,100 bytes** (1,024 numbers x 4 bytes + 8), against about 90 bytes of rule text. 1,000 passages are about **4 MB** of vectors, plus the index.
- **Workers AI:** bge-m3 costs 1,075 neurons per million input tokens, and the free allowance is 10,000 neurons a day (about 9 million tokens). A rule is about 30 tokens, so 1,000 passages are about 30,000 tokens, roughly **32 neurons**: free, and about **$0.0004** beyond the allowance ($0.011 per 1,000 neurons). Each search embeds one short question.

## Screenshots

- `claude.png`: Claude, as Hassan (shared tier): a 15% discount refused, up to 10% "(Discount policy, line 3)"; the opened tea pack "(Returns policy, line 4)"; Dish Soap 500ml found by meaning; and an abstention: "Do we sell anything for keeping vaccines cold?" gets "the catalogue doesn't seem to have it". Claude answered the Lahore weather question from its own weather search without asking the server, which shows the abstention only happens when the model calls the tool.
- `chatgpt.png`: ChatGPT, as Indus Retail (imran2@indus-retail.example, dedicated tier): the same discount question answered with Indus's own limit of 5% "(Discount policy, line 3)", and an abstention: extra pay for Sunday work is not covered by the policies.
- `explain.png`: `npm run db:explain`. Plan 1 reads every rule (Seq Scan), which is fastest at about a dozen rules; plan 2 shows `Index Scan using policy_passages_embedding_hnsw`, so the index is ready for when the policies grow.

## What I learned

- **Search by meaning is like a filing clerk who knows what each rule is about.** Every numbered rule is filed on its own card with its document and line, like a voucher reference. The model turns each card into 1,024 numbers, and a question is matched to the cards whose numbers point the same way.
- **Cite or abstain.** Like ticking back to a source document in an audit: every answer names its rule and line, so anyone can check it. When nothing is close enough, the honest answer is "our policies don't cover this, ask the manager", never the closest wrong rule.
- **Same rules as the rest of the data.** The passages live in the same Neon tables under the same row-level security, so Hassan's search can never return an Indus rule. My cross-tenant test proves it, even with Indus's secret rule copied into the wrong database.
- **Measure, don't guess.** The question set is like a monthly reconciliation: a fixed list with known answers, run on every change, and CI fails the build if retrieval gets worse.
- _( As an Accountant i relate the concept of concept of index card which holds reference number and which has information like company name, reference of the document, the rule itself and the meaning of the code i.e what is the function of code here with the section 220 (5) of the Companies Act 2017 which says that the books of accounts together with the vouchers relevant to any entry in such books of account shall be kept in good order and this proves the importance and direct link of voucher to every ledger entry. here the script files the card, the server finds them, the AI assistant reads them out and the person check the reference)_
