# Step 08 defence video script (up to 5 minutes)

Step 08 ends milestone 2, so it needs a short screen recording. Speak in your own words; the lines below are a guide, not something to read word for word. Record with **Win + Alt + R** (Xbox Game Bar), OBS or Loom.

## 1. It works (about 1 minute)

**Show:** Claude, signed in as Hassan. Ask: *"Can I give a 15% discount to a new customer?"* Then ChatGPT, signed in as Imran, with the same question. Then, in either app: *"What's the weather in Lahore tomorrow?"*

**Say:** "This is my step 08 server, live on Cloudflare. Hassan Wholesale's answer is 'no, up to 10%', and it cites the Discount policy, line 3. Indus Retail's answer to the same question is 5%, from its own policy. When I ask about the weather, the server abstains: it says our policies don't cover it, instead of guessing."

## 2. One tool end to end: `search_sales_policy` (about 1.5 minutes)

**Show:** `src/index.ts` (the `search_sales_policy` tool), then `src/retrieval.ts` (`searchPolicies`), then `SEARCH_POLICY_SQL` and `citeOrAbstain` in `src/retrieval-core.js`.

**Say:**
1. "Claude sends my question with my access token. The tenant module reads my company from the token only, never from what the AI types."
2. "`embed()` turns the question into 1,024 numbers with bge-m3, through the Worker's AI binding. The policies were embedded with the same model, because two models' numbers can't be compared, like two currencies with no exchange rate."
3. "`forTenant` opens one transaction, sets my company, and runs the search: the three passages whose numbers point closest to my question, using pgvector's cosine distance."
4. "`citeOrAbstain` keeps only the passages above the threshold. Each comes back with its document and line, so the AI can cite it. If none is left, the answer is `abstained: true`."

## 3. One tenant-isolation decision (about 1 minute)

**Show:** migration `0007` (the `ENABLE` and `FORCE ROW LEVEL SECURITY` lines and the policies), then `tests/tenancy/cross-tenant-search.test.ts`.

**Say:** "I kept the vectors inside Neon, in ordinary tables with forced row-level security, instead of a separate vector database. A separate one would be a second copy of every company's documents, with its own rules to get wrong. Here, the database itself only shows the rows of the company set for the transaction, and with no company set it shows nothing. My test gives Indus a secret saffron rebate rule and has Hassan search for it in its exact words: it never comes back, even when I copy the secret into the wrong database by mistake."

## 4. One change I made (about 1 minute)

Pick one:

- **The threshold:** "I ran the question set with the real model. The weakest correct answer scored _X_ and the strongest off-topic one _Y_, so I set the threshold to _Z_, between them."
- **The test embedder:** "The tests and CI use a simple word-list embedder instead of the real model, so they run without a network or a Cloudflare account and always give the same numbers. CI fails the build if the question set gets worse."
- **One passage per rule:** "Each numbered rule is its own passage with its line number, so the citation points at exactly one rule, like a voucher number, not at a whole document."

## 5. Close (15 seconds)

**Say:** "All 111 tests pass, the question set passes in CI, and the step is tagged step-08-done in my fork."

After recording, upload the video (YouTube *unlisted*, or Google Drive with "anyone with the link") and paste the link into the **Defence video** line at the top of `NOTES.md`.
