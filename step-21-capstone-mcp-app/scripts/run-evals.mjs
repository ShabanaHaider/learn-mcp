// Runs the EVAL SET (evals/prompts.json) against a real Claude model.
//
//   npm run evals                 both parts below
//   npm run evals -- choice       part 1 only
//   npm run evals -- connector    part 2 only
//   npm run evals -- --check      no network, no key: only checks that the prompt file and the tool list agree
//   npm run evals -- --only 1,2,3 only these prompt numbers
//
// PART 1, the choice-only eval: each prompt goes to the Claude API together with the server's tool
//   definitions. The model says which tool it WOULD call, and with what arguments; nothing runs. This
//   is what you re-run after rewording a description. The definitions come from your staging server's
//   tools/list when STAGING_MCP_URL and STAGING_MCP_TOKEN are set, otherwise from the committed copy
//   evals/tools.snapshot.json (a test keeps that copy in step with the code).
// PART 2, the connector run: the read-only prompts go to the Claude API with your staging server
//   attached through the MCP connector. The connector REALLY RUNS the tools Claude calls, on your staging
//   company's data, and returns no screens (widgets are checked by hand in the manual pass). Only prompts
//   marked runThroughConnector are sent, and the test suite guarantees none of them changes data.
//
// Settings, in .dev.vars (never committed) or the environment:
//   ANTHROPIC_API_KEY   needed for anything but --check. Each run costs a small amount of API credit.
//   EVAL_MODEL          optional, default claude-sonnet-5-5
//   STAGING_MCP_URL     your deployed server, https://learn-mcp-step-21.<you>.workers.dev/mcp (part 2)
//   STAGING_MCP_TOKEN   an access token for it (part 2). Get one by connecting the MCP Inspector (see SETUP.md).
// It never prints a key or token. Results are written to evals/results/automated.md.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkPromptFile, judge, resultsTable, toApiTools } from "../evals/eval-lib.js";
import { devVar } from "./database-url.mjs";

const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const args = process.argv.slice(2);
const only = args.includes("--only") ? new Set(args[args.indexOf("--only") + 1].split(",").map(Number)) : null;
const wantChoice = !args.includes("connector");
const wantConnector = !args.includes("choice");

const prompts = JSON.parse(readFileSync(root("evals/prompts.json"), "utf8")).filter((p) => !only || only.has(p.id));
const snapshot = JSON.parse(readFileSync(root("evals/tools.snapshot.json"), "utf8")).tools;

const problems = checkPromptFile(JSON.parse(readFileSync(root("evals/prompts.json"), "utf8")), snapshot);
if (problems.length > 0) {
  console.error("The eval set and the tool list disagree:\n" + problems.map((p) => `  - ${p}`).join("\n"));
  process.exit(1);
}
if (args.includes("--check")) {
  console.log(`Eval set is consistent: ${prompts.length} prompts, ${snapshot.length} tools in the snapshot.`);
  process.exit(0);
}

const apiKey = devVar("ANTHROPIC_API_KEY");
if (!apiKey) {
  console.error("ANTHROPIC_API_KEY is not set. Put it in .dev.vars (see .dev.vars.example), or do the manual pass in evals/manual-pass.md instead.");
  process.exit(1);
}
const model = devVar("EVAL_MODEL") || "claude-sonnet-5-5";
const stagingUrl = devVar("STAGING_MCP_URL");
const stagingToken = devVar("STAGING_MCP_TOKEN");

async function claude(body, beta) {
  const headers = { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
  if (beta) headers["anthropic-beta"] = beta;
  const response = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers, body: JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) throw new Error(`Claude API ${response.status}: ${text.slice(0, 300).replace(apiKey, "[key]")}`);
  return JSON.parse(text);
}

const system = (persona) =>
  `You are the assistant inside Stockroom Inventory, stock and purchasing software for small distributors and retailers. You are talking to a member of the ${persona} team. ` +
  `Today is 2026-12-12. Use the tools you have to help; if a request needs a tool, call it.`;

// The live tool list from the staging server, if we were given a token (a plain MCP call over HTTP).
async function liveTools() {
  const response = await fetch(stagingUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${stagingToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  if (!response.ok) throw new Error(`tools/list answered ${response.status}. Is STAGING_MCP_TOKEN still valid? Tokens expire; get a fresh one.`);
  const text = await response.text();
  const data = text.startsWith("{") ? JSON.parse(text) : JSON.parse(text.split("\n").find((l) => l.startsWith("data:")).slice(5));
  return data.result.tools;
}

// The tools the connector run may NOT use: everything that is not marked read-only.
const switchedOff = Object.fromEntries(snapshot.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => [t.name, { enabled: false }]));

const sections = [];
let anyFailure = false;

if (wantChoice) {
  const source = stagingUrl && stagingToken ? "your staging server's tools/list" : "evals/tools.snapshot.json";
  const tools = stagingUrl && stagingToken ? await liveTools() : snapshot;
  console.log(`Part 1, choice only: ${prompts.length} prompts, ${tools.length} tools from ${source}, model ${model}`);
  const rows = [];
  for (const prompt of prompts) {
    const reply = await claude({ model, max_tokens: 1024, system: system(prompt.persona), tools: toApiTools(tools), tool_choice: { type: "auto" }, messages: [{ role: "user", content: prompt.prompt }] });
    const use = reply.content.find((b) => b.type === "tool_use");
    const { verdict, detail } = judge(prompt, use ? { name: use.name, input: use.input } : null);
    rows.push({ prompt, verdict, detail, chose: use?.name ?? "" });
    console.log(`  ${String(prompt.id).padStart(2)}  ${verdict.padEnd(15)} ${use?.name ?? "(no tool)"}`);
  }
  anyFailure ||= rows.some((r) => !["pass", "overlap"].includes(r.verdict));
  sections.push(`## Part 1: choice only\n\nTool definitions from ${source}. Model: ${model}.\n\n${resultsTable(rows)}`);
}

if (wantConnector) {
  if (!stagingUrl || !stagingToken) {
    console.log("Part 2 skipped: set STAGING_MCP_URL and STAGING_MCP_TOKEN in .dev.vars to run it.");
    sections.push("## Part 2: connector run\n\nNot run (no staging URL and token).");
  } else {
    const chosen = prompts.filter((p) => p.runThroughConnector);
    console.log(`Part 2, connector run: ${chosen.length} read-only prompts, model ${model}`);
    const rows = [];
    for (const prompt of chosen) {
      const reply = await claude(
        {
          model,
          max_tokens: 1500,
          system: system(prompt.persona),
          messages: [{ role: "user", content: prompt.prompt }],
          mcp_servers: [{ type: "url", url: stagingUrl, name: "stockroom", authorization_token: stagingToken }],
          // A second lock: every tool that is not read-only is switched OFF for this run, so even a model that
          // wants to create an order cannot, whatever the prompt says.
          tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom", configs: switchedOff }],
        },
        "mcp-client-2025-11-20",
      );
      const use = reply.content.find((b) => b.type === "mcp_tool_use");
      const result = use ? reply.content.find((b) => b.type === "mcp_tool_result" && b.tool_use_id === use.id) : null;
      let { verdict, detail } = judge(prompt, use ? { name: use.name, input: use.input } : null);
      if (use && result?.is_error) detail = `${detail}${detail ? "; " : ""}the tool reported an error`;
      rows.push({ prompt, verdict, detail, chose: use?.name ?? "" });
      console.log(`  ${String(prompt.id).padStart(2)}  ${verdict.padEnd(15)} ${use?.name ?? "(no tool)"}${result?.is_error ? "  (tool error)" : ""}`);
    }
    anyFailure ||= rows.some((r) => !["pass", "overlap"].includes(r.verdict));
    sections.push(`## Part 2: connector run (read-only prompts, tools really ran, no screens)\n\n${resultsTable(rows)}`);
  }
}

mkdirSync(root("evals/results"), { recursive: true });
const stamp = new Date().toISOString().replace("T", " ").slice(0, 16);
writeFileSync(root("evals/results/automated.md"), `# Automated eval results\n\nRun at ${stamp} UTC.\n\n${sections.join("\n\n")}\n`);
console.log("\nWrote evals/results/automated.md. Read it, then do the manual pass (evals/manual-pass.md).");
process.exit(anyFailure ? 2 : 0);
