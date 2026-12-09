# Evals: does the model pick the right tool?

Tests check that the **code** does the right thing. Evals check that the **model** picks the right tool from your
descriptions. A reworded description can silently break a customer's workflow, and no test of code will notice.

**Accounting picture:** the tests are the trial balance (are the sums right?). The evals are handing a new clerk
ten real invoices and watching which ledger each one goes in.

## The pieces

| File | What it is |
| --- | --- |
| `prompts.json` | 30 realistic requests from a sales manager or sales staff, each with the expected tool, the expected arguments and the screen (widget) |
| `tools.snapshot.json` | The tool list as the model sees it. `tests/contract.test.ts` fails if the code and this file differ, so the evals are always judged against the real tools |
| `eval-lib.js` | The judge: **PASS**, **OVERLAP** (a tool I listed as acceptable), **FAIL (arguments)**, **FAIL (tool)**, **FAIL (no tool)** |
| `results/automated.md` | The table from the last `npm run evals` |
| `manual-pass.md` | The table you fill in by hand in Claude and ChatGPT |

## Two parts, and why

1. **Choice only** (`npm run evals -- choice`). Sends each prompt and the tool definitions to the Claude API and
   reads which tool the model *would* call. Nothing runs. Cheap, safe, repeatable: run it after every wording change.
2. **Connector run** (`npm run evals`, with `STAGING_MCP_URL` and `STAGING_MCP_TOKEN`). The read-only prompts go
   through Claude's MCP connector to your staging server, and the tools **really run**. It proves the whole chain
   (sign-in, tool, database) answers sensibly. Every tool that is not read-only is switched **off** for this run.
   It returns no screens, so screens are checked in the manual pass.

The manual pass in claude.ai, Claude Desktop and ChatGPT covers what no script can: the real apps, the screens, the
confirmations.

## Which tools the 30 prompts do not cover

The 30 prompts cover 23 of the 31 tools. Not covered as an *expected* answer: `remove_member`,
`cancel_sales_report`, `update_company_playbook` and `add_policy_document` (the dangerous tools of step 16, which
need a typed confirmation and are tested in `tests/security.test.ts`), `get_company_playbook`, `compare_designs`,
`start_sales_report` (the rival of `generate_sales_report`, accepted as an overlap in prompt 16) and `create_order`
(deliberately never expected: the order-entry prompt expects the order form to open first). If you want more than
30, add prompts for these and change `EXPECTED_PROMPTS` in `eval-lib.js`.

## My overlap suspects (hypotheses to test, not conclusions)

I read the 31 descriptions looking for tools whose jobs sound alike. Your results decide whether they are real:

| Suspects | Why they might be confused | Prompts that test it |
| --- | --- | --- |
| `get_sales_summary` and `answer_business_question` | Both rank products and customers (`top_products`, `best_customers`) | 2, 3 |
| `generate_sales_report` and `start_sales_report` | Both build the year-end report in the background; one is a Task, one is a plain tool | 16 |
| `list_recent_events` and `list_orders` | Both can answer "what's new?" | 9 |
| `open_order_form`, `add_to_draft`, `create_order` | Three ways to start an order | 11, 12 |
| `describe_schema` and `compare_designs` | Both talk about how the database is designed | 30 |

For each pair, the questions to ask in the review are: does the model ever choose the "wrong" one? Could one tool
do the job of both? What would a customer lose if I removed one? **You decide** each change; I only propose.

## Reading the results

- **FAIL (no tool)**: the model answered in words. Is the description missing the words the person used?
- **FAIL (arguments)**: right tool, wrong arguments. Is a description or an enum unclear?
- **OVERLAP**: not a failure, but note which tool won. A pair that overlaps often is a merge candidate.
- A prompt that passes in the choice-only run can still fail in the app (it sees your real screen and the model
  there may differ). That is why the manual pass is not optional.
- Models are not perfectly repeatable: run a suspicious prompt twice before you change a description.
