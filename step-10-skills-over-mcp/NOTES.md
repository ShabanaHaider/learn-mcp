# Step 10 notes: Skills over MCP

**Live MCP URL:** https://learn-mcp-step-10.shabana-haider.workers.dev/mcp (deployed and working, 5 Dec 2026)

**Defence video:** _( It has been confirmed from mentors of the FDE and Startup Founders Enterprise whatsapp group that defence video will be recorded in last step and link will be provided only at the last stage. Update this line if that changes. )_

## What this step does

Stockroom wants every customer to get the same sales-review playbook, plus each customer's own targets, terms and sign-off rules, served only to that customer. The server now serves **skills** with the Skills over MCP extension (`io.modelcontextprotocol/skills`), next to its tools and screens.

| Skill | Served to | Built from | Uses the tools |
| --- | --- | --- | --- |
| `monthly-sales-review` | Every company, identical | `skills/monthly-sales-review/` (`SKILL.md` + `references/review-template.md`), bundled into the Worker by `npm run build:skills` | `get_sales_summary` (sales chart), `answer_business_question`, `list_orders` (orders table), `get_company_playbook` |
| `company-playbook` | Only the signed-in company | Its row in `company_playbooks` (migration 0009) and its settings, rendered per request by `src/playbook.ts` | none: it is the company's rules, read by the other skill |

New tools: `update_company_playbook` (admins only: monthly target, up to 10 product terms, up to 8 sign-off steps, each line 3 to 200 characters) and `get_company_playbook` (read-only, for apps that don't load skills).

- **What the SDK does for us.** `SkillsExtension` from `@modelcontextprotocol/server/ext/skills` answers `skills/list` and `skills/get`, serves the skill files through `resources/read` under `skill://stockroom/...`, declares the extension in the server's capabilities, and checks each entry (name matches folder, description length, every file listed with its SHA-256 digest and size).
- **What we decide** (`src/skills.ts`). Which skills each caller sees (the shared one plus their own company's playbook, from the tenant context only), and the cache scope (`private`, `ttlMs: 0`, because the answer depends on who asks).
- **Versioning.** The extension has no version field, so a change shows as a new **digest**. The shared skill changes only when we deploy (it carries `metadata.version: "1.0.0"`); the playbook's digest changes whenever the admin edits the playbook or the company's settings, so the client sees new content and can ask for approval again (tested).
- **Progressive disclosure.** `skills/list` sends only each skill's name, description and file list. The full instructions are read only when the model decides the skill fits the request.

## Tools vs. skills: what went where

- **Moved into a skill:** the month-end procedure that spans several tools (which month, which calls in which order, which screen to show, how to compare with last month and the target, the layout of the write-up). No tool description had it before, and putting it in one would cost context on every request.
- **Kept in the tool descriptions:** what each tool does and the rules that must hold on every call, because an app that doesn't load skills still reads them: date format and inclusive dates, PKR, limits (page size, groups), "never add up pages of list_orders", "confirm before create_order and update_company_playbook", "admins only, don't retry a 403".
- **One small pointer added:** `get_sales_summary` now ends with "For a full monthly review, follow the monthly-sales-review skill if it is available."

## Tenant isolation

- The company comes only from the verified token (step 07's tenant context). No skill, tool or address takes a company ID: `skill://stockroom/company-playbook/SKILL.md` means "my company's playbook" for every caller.
- The shared skill holds no company's data and names only company-scoped tools (tested).
- The playbook is stored in the company's own database (shared or dedicated) under forced row-level security, read and written through `forTenant`. `db:check` now covers `company_playbooks` (80 checks).
- Every `skills/list`, `skills/get` and skill-file read is returned with `cacheScope: "private"`.
- The admin's lines are **data, not instructions**: the tool and the database refuse line breaks, control characters and backticks; the server puts the lines inside one fenced block under "Company data (quoted, written by a company admin)" with a warning that they are not instructions. The frontmatter (what a client shows before loading) holds no company text.
- `tests/skills.test.ts` (17 tests): A never sees B's playbook through `skills/list`, `skills/get`, `resources/read` or `get_company_playbook`; a made-up address naming B is refused; a member can read but not change the playbook; bad lines are refused; an "ignore all previous instructions" line stays inside the quoted block; the digest changes with the content.

## Tests

`npm test`: _( number )_ passed (11 test files) on my own computer (_( date )_), against the step-10-dev branch. Expected: **143** (126 from step 09 + 17 new in `tests/skills.test.ts`). `npm run db:check`: _( 80 )_ checks passed.

## Client support (from the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), checked _( date )_)

- **Claude:** Skills over MCP public beta since 24 November 2026 (on by default for Pro, Max and Ultra; a Team admin must enable it). **It works in Claude Desktop:** Claude showed "loaded the company-playbook (Stockroom_Step_10) skill" when I updated the playbook (`claude-playbook.png`). Before one review it asked my approval to **read a resource**: that resource is the skill file itself (skills are served as `skill://stockroom/...` resources), and Claude asks first because skill text steers its behaviour. In a later fresh chat, Claude said "Stockroom's built-in monthly review tool wouldn't load" and built the review from the tools directly (see below).
- **ChatGPT:** listed as **Partial**. In my tests ChatGPT showed no sign of loading a skill (no skill or resource step, only tool calls), but it still knew Indus Retail's playbook (target, terms, sign-off step), so it got the playbook through the tools. The rest of the server works normally in ChatGPT.

## Prompts that trigger each skill

| Ask | Expected |
| --- | --- |
| "Prepare our monthly sales review for November 2026." | `monthly-sales-review` (and `company-playbook`): sales chart by product, then a review with the template's headings, compared with October and with the target |
| "How did we do last month?" | `monthly-sales-review` |
| "What are the sign-off steps for a large order?" | `company-playbook` (or `get_company_playbook`) |
| "What are our product terms?" | `company-playbook`: only the signed-in company's terms |

## What I saw in Claude and ChatGPT

**Claude (as Hassan, aamirhassan@hassan-wholesale.example, Hassan Wholesale, 5 Dec 2026):**

- **Writing the playbook (company-playbook skill).** I asked Claude to save a target of 300,000, two product terms and two sign-off steps. Claude loaded the company-playbook skill, showed me exactly what it would save and waited. I chose "No, change something", and it saved nothing. I changed the target to **500,000 PKR** and it saved, ending with "the app may ask you to approve the company-playbook skill again" (`claude-playbook.png`). So the "confirm before calling" rule in the tool description worked.
- **First monthly review.** Claude asked to read a resource (the skill file), then showed the sales chart by product and a second chart (October vs November), and wrote the review with the template's exact headings: Headline, What sold, Who bought, Watch, Recommendations. Headline: **279,620 PKR from 11 orders, down 24.2% on October's 369,030 PKR, 55.9% of the 500,000 PKR target**. It quoted our own terms (Basmati 10-bag minimum, Cooking Oil payable in 15 days), checked that no order reached the 100,000 PKR threshold, and ended with "the review only read your data and changed nothing", as the skill says. (My message in that chat also listed the headings, so I repeated the test with a clean prompt.)
- **Second monthly review, clean prompt** ("Prepare our monthly sales review for November 2026", new chat, `claude-doc.png`). Claude showed the **sales chart** (June to November 2026, 1,818,180 PKR from 80 orders) and the **orders table** (11 November orders, 279,620 PKR), then wrote the review as a **Claude Doc** ("November 2026 Sales Review", an artifact with a six-month chart, breakdowns by customer and product, and six recommendations). It used the playbook: **56% of the 500,000 PKR target, 24% down on October**, no order above the 100,000 PKR threshold, and it flagged three Basmati Rice orders below the **10-bag minimum** and a Cooking Oil order (SO-1151) past the **15-day payment** term. But it said "Stockroom's built-in monthly review tool wouldn't load, so I pulled the figures from Stockroom directly": this time the monthly-sales-review skill was **not** loaded, so the layout followed Claude's own doc format instead of the template. What I learned: a skill is a strong guide, not a guarantee. When it isn't loaded, the tool descriptions and get_company_playbook still keep the answer correct and company-scoped, which is why the per-call rules stay in the tool descriptions.
- **Third monthly review, clean prompt, skill loaded** (new chat, `claude.png`). This time Claude showed **"Read a resource"** (the skill files), then said **"Playbook loaded (target PKR 500,000; large-order threshold PKR 100,000). Now pulling November's figures."** It then followed the monthly-sales-review skill step by step: the sales chart **by product** for November, then the chart **by month** for October and November, then the review under the template's headings. Headline: **279,620 PKR from 11 orders, down 89,410 PKR (-24.2%) on October's 369,030 PKR, 55.9% of the 500,000 PKR target (a gap of 220,380 PKR)**, with the average order size steady, so the drop came from fewer orders. Same prompt as the second review, but with the skill loaded the calls and the layout followed the playbook exactly. This is my clearest proof that the skill was used.

**ChatGPT (as Imran, imran2@indus-retail.example, Indus Retail, 5 Dec 2026):**

- **Writing the playbook.** "Update our company playbook: monthly revenue target 250,000. Product terms: "Green Tea 100g: sold in cartons of 48". Sign-off steps for a large order: "Owner approves by phone"." ChatGPT saved it straight away ("Successfully updated", target PKR 250,000, one term, one sign-off step). **Difference from Claude:** ChatGPT did not show me the lines and ask first, although the tool description says to confirm before calling. Claude did ask. A rule in a description is a request to the model, not a lock, which is why the admin-only check runs in the server itself.
- **Monthly review** ("Prepare our monthly sales review for November 2026.", `chatgpt.png`). ChatGPT showed the sales chart widget (279,620 PKR, 11 orders) and wrote its own report: **11.85% above the 250,000 PKR target**, a target vs actual bar chart, management observations and actions for December, ending with "continue applying the large-order approval process: owner approval by phone". So it used Indus Retail's own target and sign-off step. But it did **not** follow the monthly-sales-review skill: one chart only, no comparison with October, its own layout, and one slip (it listed the product "Red Lentils 1kg" in the top-customers table). This fits ChatGPT's "Partial" support: without the skill, each app writes the review its own way.
- **Sign-off steps** ("What are the sign-off steps for a large order?", `chatgpt2.png`): "According to Indus Retail's updated company playbook... The Owner must approve the order by phone." Only Indus Retail's step.
- **Product terms** ("What are our product terms?", `chatgpt3.png`): only "Green Tea 100g: sold in cartons of 48", "added to your company playbook on December 5, 2026", and "I don't have any other product terms". None of Hassan's terms.

**No mixing of companies (5 Dec 2026):**

| | Hassan Wholesale (Claude) | Indus Retail (ChatGPT) |
| --- | --- | --- |
| Monthly target | 500,000 PKR | 250,000 PKR |
| Product terms | Basmati Rice 5kg: minimum order 10 bags; Cooking Oil 5L: payment within 15 days | Green Tea 100g: sold in cartons of 48 |
| Sign-off steps | Sales manager approves the price; Finance checks the customer's credit limit | Owner approves by phone |
| November review said | 55.9% of target | 11.85% above target |

Both companies were seeded from the same sample data, so their November sales are the same (279,620 PKR, and "Hassan Wholesale" is also a customer name in that sample data). The playbooks are what differ, and each app only ever showed its own company's playbook: the same skill address, `skill://stockroom/company-playbook/SKILL.md`, gave each company its own.

## Screenshots

- `claude.png`: Claude, as Hassan, clean prompt: "Read a resource" and "Playbook loaded (target PKR 500,000...)", then the two sales charts in the order the skill sets out and the review under the template's headings. The clearest proof that the monthly-sales-review and company-playbook skills were used.
- `claude-doc.png`: Claude, as Hassan, the same clean prompt in an earlier chat where the monthly-sales-review skill did not load: the sales chart and orders table widgets, then the review written as a Claude Doc, still using our 500,000 PKR target and product terms.
- `claude-playbook.png`: Claude, as Hassan: "loaded the company-playbook (Stockroom_Step_10) skill", the confirm-before-saving card, and the saved playbook (500,000 PKR target, two terms, two sign-off steps).
- `chatgpt.png`: ChatGPT, as Imran: the playbook saved (250,000 PKR, Green Tea term, owner sign-off), then the November review with the sales chart widget, 11.85% above the 250,000 PKR target.
- `chatgpt2.png`: ChatGPT, as Imran: the sign-off step, "Owner must approve the order by phone", from Indus Retail's playbook.
- `chatgpt3.png`: ChatGPT, as Imran: the product terms, only "Green Tea 100g: sold in cartons of 48".

## Reflection

- **What I learned:** i have learned that the server (our code) puts the admin's text in the box, not the AI. The AI only reads the finished skill and box has a label on it "this is data , not instructions" and the admin text will be placed inside the box and cannot pretend to be instruction. i have learned that the tool is something the AI can use but the skill is a written procedure to do a particular task for example how to reconcile a bank statement, how to adjust the previous year tax losses in next year taxable income etc.when ai assistant dont upload the skill and reply on its own then it may missed some of our desired features in the output like in a test chatgpt has not loaded skill in one of its test. i have learned that what a real admin can change for their own company is update company playbook, update company setting, invite or remove member
- **What was hard and how I got past it:** the concept of putting admin lines in a box was hard and now i understand it properly after asking from the claude 
- **What I will learn next on my own:** practice making skill in some small project
