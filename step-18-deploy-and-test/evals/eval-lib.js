// Step 17: the parts of the EVALS that need no network, shared by the script that runs them
// (scripts/run-evals.mjs) and the tests that check them (tests/evals.test.ts). Plain JavaScript with
// JSDoc notes, like src/retrieval-core.js, so Node.js runs it directly and TypeScript can check it.
//
// An eval is a realistic request from a real person, with the tool (and screen) we EXPECT the model
// to pick. Accounting picture: a test of the books checks that the arithmetic is right; an eval is
// the auditor handing a new clerk ten real invoices to see which ledger each one goes into.

/**
 * @typedef {{ contains: string }} Contains
 * @typedef {{
 *   id: number,
 *   persona: string,
 *   prompt: string,
 *   expect: { tool: string, arguments: Record<string, string | number | boolean | Contains>, widget: string | null, alsoAcceptable: string[] },
 *   readOnly: boolean,
 *   runThroughConnector: boolean,
 *   note: string,
 * }} EvalPrompt
 * @typedef {{ name: string, description: string, inputSchema: Record<string, unknown>, _meta?: { ui?: { resourceUri?: string } } }} ToolDefinition
 * @typedef {"pass" | "overlap" | "wrong_arguments" | "wrong_tool" | "no_tool"} Verdict
 */

export const EXPECTED_PROMPTS = 30;

/**
 * Problems with the prompt file, as sentences (an empty list means it is fine). It checks the file
 * against the server's real tool list, so renaming a tool without updating the evals is caught.
 * @param {EvalPrompt[]} prompts
 * @param {ToolDefinition[]} tools
 * @returns {string[]}
 */
export function checkPromptFile(prompts, tools) {
  const problems = [];
  const byName = new Map(tools.map((t) => [t.name, t]));
  if (prompts.length !== EXPECTED_PROMPTS) problems.push(`The eval set has ${prompts.length} prompts; the step asks for ${EXPECTED_PROMPTS}.`);
  const seen = new Set();
  for (const p of prompts) {
    const where = `Prompt ${p.id}`;
    if (seen.has(p.id)) problems.push(`${where}: the id is used twice.`);
    seen.add(p.id);
    if (typeof p.prompt !== "string" || p.prompt.trim().length < 10) problems.push(`${where}: the prompt text is missing or too short.`);
    if (!["sales manager", "sales staff"].includes(p.persona)) problems.push(`${where}: persona must be "sales manager" or "sales staff".`);
    const tool = byName.get(p.expect?.tool);
    if (!tool) {
      problems.push(`${where}: expects the tool "${p.expect?.tool}", which this server does not have.`);
      continue;
    }
    for (const other of p.expect.alsoAcceptable ?? []) {
      if (!byName.has(other)) problems.push(`${where}: alsoAcceptable names "${other}", which this server does not have.`);
    }
    const properties = /** @type {Record<string, unknown>} */ ((tool.inputSchema && tool.inputSchema.properties) || {});
    for (const key of Object.keys(p.expect.arguments ?? {})) {
      if (!(key in properties)) problems.push(`${where}: expects the argument "${key}", which ${tool.name} does not take.`);
    }
    // The screen the tool is wired to must be the screen the prompt expects (and no screen, if none).
    const wired = tool._meta?.ui?.resourceUri ?? null;
    if ((p.expect.widget ?? null) !== wired) problems.push(`${where}: expects the screen ${p.expect.widget ?? "none"}, but ${tool.name} is wired to ${wired ?? "none"}.`);
    // A prompt that is not read-only must never be run through the connector, which really runs tools.
    if (!p.readOnly && p.runThroughConnector) problems.push(`${where}: changes data, so it must not run through the connector.`);
    if (p.readOnly && tool.annotations && tool.annotations.readOnlyHint === false) problems.push(`${where}: marked read-only, but ${tool.name} is not.`);
    if (!p.readOnly && tool.annotations && tool.annotations.readOnlyHint === true) problems.push(`${where}: marked as changing data, but ${tool.name} is read-only.`);
  }
  return problems;
}

/**
 * Does what the model sent match what we expected? Each expected value is either a plain value
 * (equal, ignoring capital letters) or { contains: "text" } (the text appears, ignoring capitals).
 * Arguments the eval does not mention are ignored: the model may add sensible extras.
 * @param {Record<string, string | number | boolean | Contains>} expected
 * @param {Record<string, unknown>} actual
 * @returns {string[]} what did not match, as sentences
 */
export function argumentMismatches(expected, actual) {
  const out = [];
  for (const [key, want] of Object.entries(expected)) {
    const got = actual?.[key];
    if (got === undefined) {
      out.push(`${key} was not sent`);
      continue;
    }
    if (typeof want === "object" && want !== null) {
      if (!String(got).toLowerCase().includes(want.contains.toLowerCase())) out.push(`${key} should contain "${want.contains}" but was "${got}"`);
    } else if (String(got).toLowerCase() !== String(want).toLowerCase()) {
      out.push(`${key} should be "${want}" but was "${got}"`);
    }
  }
  return out;
}

/**
 * The verdict for one prompt.
 *   pass             the expected tool, with the expected arguments
 *   overlap          a different tool we listed as acceptable: not wrong, but a sign two tools do one job
 *   wrong_arguments  the expected tool, with arguments that do not match
 *   wrong_tool       a tool we did not expect
 *   no_tool          the model answered in words and called nothing
 * @param {EvalPrompt} prompt
 * @param {{ name: string, input: Record<string, unknown> } | null} chosen
 * @returns {{ verdict: Verdict, detail: string }}
 */
export function judge(prompt, chosen) {
  if (!chosen) return { verdict: "no_tool", detail: "the model called no tool" };
  if (chosen.name === prompt.expect.tool) {
    const problems = argumentMismatches(prompt.expect.arguments ?? {}, chosen.input ?? {});
    return problems.length === 0 ? { verdict: "pass", detail: "" } : { verdict: "wrong_arguments", detail: problems.join("; ") };
  }
  if ((prompt.expect.alsoAcceptable ?? []).includes(chosen.name)) return { verdict: "overlap", detail: `chose ${chosen.name} instead` };
  return { verdict: "wrong_tool", detail: `chose ${chosen.name}` };
}

/**
 * The tool list as the Claude API wants it.
 * @param {ToolDefinition[]} tools
 */
export function toApiTools(tools) {
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
}

/**
 * A results table in Markdown.
 * @param {{ prompt: EvalPrompt, verdict: Verdict, detail: string, chose: string }[]} rows
 */
export function resultsTable(rows) {
  const mark = { pass: "PASS", overlap: "OVERLAP", wrong_arguments: "FAIL (arguments)", wrong_tool: "FAIL (tool)", no_tool: "FAIL (no tool)" };
  const lines = ["| # | Who | Prompt | Expected | Chose | Result | Note |", "| --- | --- | --- | --- | --- | --- | --- |"];
  for (const r of rows) {
    const text = r.prompt.prompt.replace(/\s+/g, " ").replace(/\|/g, "/");
    lines.push(`| ${r.prompt.id} | ${r.prompt.persona} | ${text.length > 70 ? `${text.slice(0, 67)}...` : text} | ${r.prompt.expect.tool} | ${r.chose || "none"} | ${mark[r.verdict]} | ${r.detail.replace(/\|/g, "/")} |`);
  }
  const count = (v) => rows.filter((r) => r.verdict === v).length;
  lines.push("", `Passed ${count("pass")} of ${rows.length}. Overlaps ${count("overlap")}. Failed ${rows.length - count("pass") - count("overlap")}.`);
  return lines.join("\n");
}
