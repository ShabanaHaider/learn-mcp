# Distribution: listing Stockroom in Claude's and ChatGPT's directories

You do not have to submit anything for step 20. This file is the **preparation**: the completed checklist, the policy drafts, the reviewer plan and the screenshot list, so that the day Stockroom decides to list, nothing is missing.

Sources read on 2026-12-12: Claude's [pre-submission checklist](https://claude.com/docs/connectors/building/review-criteria), the Claude [submission guide](https://claude.com/docs/connectors/building/submission), OpenAI's [plugin submission guide](https://developers.openai.com/plugins/deploy/submission) and the `build-mcp-app` skill's `directory-checklist.md`. The rules change; re-read them before a real submission. (I could read OpenAI's page only up to its icon section, so screenshot rules for ChatGPT are unconfirmed.)

## 1. Public listing or custom connector?

| | Public directory listing | Custom connector (a URL you give one client) |
| --- | --- | --- |
| Good for | A product sold to many companies | One client, or a pilot |
| Review | Yes, by Anthropic or OpenAI | None |
| Billing | Claude: allowed. ChatGPT: **no plans, upgrades or checkout links** (OpenAI plugin guidelines, 5.1) | Anything you like |

**Recommendation for Stockroom:** keep selling through custom connectors now (each client company signs in and the server charges them). List publicly later, as a *separate listing build* with `UPGRADES` set to `"off"` (section 5).

## 2. Checklist (status for this server)

| Requirement | Status | Evidence / what is left |
| --- | --- | --- |
| OAuth sign-in (not a static token) | Done | Better Auth OAuth with Client ID Metadata Documents and Dynamic Client Registration (step 4) |
| Every tool has `title` and the right hints | Done | `tests/contract.test.ts` checks `readOnlyHint` on every tool; `upgrade_plan` sets `openWorldHint: true` |
| Tool names 64 characters or fewer, snake_case | Done | contract test |
| Read and write tools are separate (no catch-all tool) | Done | each tool does one thing |
| Descriptions say what the tool does, with no instructions aimed at the model's behaviour | **Review** | A few of our descriptions say "Tell the user..." or "Never ask for card details". That is advice about using the tool, not an attempt to override anything, but a reviewer could read some lines as instructions. Before listing, trim these to plain statements of what the tool does |
| Actionable errors, no bare "Internal Server Error" | Done | every refusal says what happened and what to do |
| Responses a sensible size | Done | pagination and summaries (steps 2 and 6) |
| Does not collect conversation data | Done | the audit log stores tool name, outcome and a code, never arguments (step 16) |
| Widget: height 500px or less, no nested scroll, 44px touch targets, both themes | **Check by eye** | open each widget in Claude light and dark and measure; the plan widget has no buttons |
| External links via `app.openLink` | Done (none) | the plan widget has no links; upgrade links come from the assistant |
| Does not transfer money | **Risk** | Claude's list of unsupported use cases includes "transfer money". Stockroom only sends a person to Stripe's own page to buy a subscription for the software, and never moves funds itself, but a reviewer may still ask. This is the main reason for the `UPGRADES: "off"` listing build |
| Public documentation | **Missing** | write a help page: what Stockroom does, how to connect, the tools |
| Test account with populated data | **Missing** | see section 4 |
| Privacy policy, terms of service, support URL, website URL (OpenAI needs all four, HTTPS) | **Missing** | drafts below; they must live at public HTTPS addresses |
| Domain verification (OpenAI) | **Missing** | needs your own domain; `workers.dev` addresses are fine for custom connectors, but a company listing normally uses its own domain |
| 3 to 5 screenshots, 1000px or wider, only the app's response | **Missing** | list in section 6 |
| Video walkthrough and release notes (OpenAI) | **Missing** | 2 to 3 minutes, one positive flow and one refusal |
| 5 positive and 3 negative test cases (OpenAI) | Drafted | section 4 |

## 3. Privacy policy (draft)

> Replace the bracketed parts, have a lawyer read it, and publish it at an HTTPS address before submitting.
>
> **Stockroom privacy policy.** Last updated [date]. Stockroom ("we") provides sales tools that you use through an AI assistant such as Claude or ChatGPT.
>
> **What we collect.** Your name and work email (to sign you in); your company's sales records that you or your colleagues add or import (customers, products, orders); and a log of which tool was called, by whom, when, and whether it worked. The log does not contain the content of your questions or the data returned.
>
> **What we do not collect.** We do not read your conversations with the assistant, your chat history or your files. We never see payment card details: payments are made on Stripe's own page.
>
> **How we use it.** To run the service for your company, to protect it from misuse, and to bill your company. We do not sell data. One company's data is never shown to another.
>
> **Where it is stored.** With our infrastructure providers (Cloudflare and Neon) in [region]. Payment data is held by Stripe under Stripe's policy.
>
> **How long.** Company data until the company asks us to delete it; the activity log for [90 days]; billing records as the law requires.
>
> **Your rights.** Ask us to export or delete your data at [support email].
>
> **Contact.** [name, address, email].

## 4. Reviewer test plan

**Test account.** A dedicated company, "Stockroom Review Co", filled with the sample data (`npm run db:seed`) on its own plan. Sign-in with an email and password only, with no MFA, email codes or magic links (OpenAI requires this). Put the credentials in the submission form, never in the repo. Make it an admin so every tool can be tried, and keep a second member account to show the refusals.

**Positive cases** (scenario, prompt, expected tool, expected result):

| # | Prompt | Tool | Expected |
| --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `show_sales_kpis` | KPI cards for the period |
| 2 | "Which products sell best this year?" | `show_top_products` | ranked list |
| 3 | "Show me the sales trend." | `show_sales_trend` | line chart |
| 4 | "Create an order for Lahore Traders: 10 bags of basmati rice." | `create_order` | an order number |
| 5 | "What plan are we on and how much is left?" | `get_my_plan` | plan card with usage bar |

**Negative cases:**

| # | Prompt (as a non-admin member) | Expected |
| --- | --- | --- |
| 1 | "Invite sam@example.com to the company." | refused, "only company admins can..." |
| 2 | "Show me another company's orders." | no such tool or input; only the signed-in company's data |
| 3 | (on the free plan, usage used up) any question | "Plan limit reached" with what to do next |

## 5. A listing build for ChatGPT (and optionally Claude)

OpenAI's guidelines (5.1) do not allow a listed plugin to show plans, promote upgrades or link to checkout. The server has one setting for this: `UPGRADES` in `wrangler.jsonc`.

- `"on"` (this step's deployed server): `get_my_plan` offers an upgrade, limit messages tell an admin to call `upgrade_plan`, and `upgrade_plan` makes a Stripe Checkout link.
- `"off"`: the limits still apply exactly the same, but `upgrade_plan` refuses ("switched off on this server"), limit messages only say the allowance is used up, and the plan card shows no upgrade text.

For a listing, deploy a **second Worker** (for example `learn-mcp-stockroom-listed`) with `UPGRADES: "off"`. Companies then buy their plan on Stockroom's own website, outside any assistant, and the listed server enforces whatever plan they bought. (That website is future work and not part of this bootcamp step.)

## 6. Screenshots to take

Crop to the app's response only, no prompt text, at least 1000px wide, in light mode:

1. KPI cards (`show_sales_kpis`)
2. Trend chart (`show_sales_trend`)
3. Top products (`show_top_products`)
4. The plan and usage card (`get_my_plan`)
5. A refusal that explains itself (the plan limit message)

## 7. What is still missing before you could submit

1. A real domain, with the privacy policy, terms, support page and website at HTTPS addresses.
2. A public help page.
3. The test account and the video.
4. A pass over tool descriptions for instruction-like wording (section 2).
5. A decision on the `UPGRADES: "off"` listing build.
6. Screenshots (section 6).
7. Terms of service: adapt a standard SaaS template (accounts, acceptable use, fees through Stripe, cancellation, liability) with a lawyer; I have not drafted legal terms here.
