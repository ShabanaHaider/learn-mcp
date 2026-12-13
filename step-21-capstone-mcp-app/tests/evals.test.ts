// Tests for the eval set itself (evals/prompts.json) and its judge (evals/eval-lib.js).
// These need no network and no API key: they check that the 30 prompts still point at real tools,
// real arguments and the right screens, and that the judge says what it should. The evals that call
// a model are run by npm run evals, not here.
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { argumentMismatches, checkPromptFile, EXPECTED_PROMPTS, judge, resultsTable, toApiTools } from "../evals/eval-lib.js";

const prompts = JSON.parse(env.TEST_EVAL_PROMPTS);
const tools = JSON.parse(env.TEST_TOOLS_SNAPSHOT).tools;

describe("the eval set", () => {
  it("has 30 prompts and every one points at a real tool, a real argument and the right screen", () => {
    expect(prompts).toHaveLength(EXPECTED_PROMPTS);
    expect(checkPromptFile(prompts, tools)).toEqual([]);
  });

  it("asks like both kinds of person: inventory managers and store staff", () => {
    const who = new Set(prompts.map((p: { persona: string }) => p.persona));
    expect([...who].sort()).toEqual(["inventory manager", "store staff"]);
  });

  it("covers at least 22 different tools, so a change to most tools is noticed", () => {
    const covered = new Set(prompts.map((p: { expect: { tool: string } }) => p.expect.tool));
    expect(covered.size).toBeGreaterThanOrEqual(22);
  });

  it("can run through the connector ONLY prompts that read: nothing that changes data", () => {
    const byName = new Map(tools.map((t: { name: string }) => [t.name, t]));
    for (const p of prompts.filter((p: { runThroughConnector: boolean }) => p.runThroughConnector)) {
      for (const name of [p.expect.tool, ...p.expect.alsoAcceptable]) {
        const tool = byName.get(name) as { annotations?: { readOnlyHint?: boolean } };
        // alsoAcceptable tools that change data are fine (the run switches them off), but the EXPECTED one must read.
        if (name === p.expect.tool) expect(tool.annotations?.readOnlyHint, `prompt ${p.id}: ${name}`).toBe(true);
      }
    }
  });

  it("the checker really catches a broken prompt file", () => {
    const broken = structuredClone(prompts);
    broken[0].expect.tool = "get_everything";
    broken[1].expect.arguments = { colour: "red" };
    broken[3].expect.widget = null;
    const problems = checkPromptFile(broken, tools);
    expect(problems.some((p) => p.includes("get_everything"))).toBe(true);
    expect(problems.some((p) => p.includes('"colour"'))).toBe(true);
    expect(problems.some((p) => p.includes("screen"))).toBe(true);
    expect(checkPromptFile(broken.slice(1), tools).some((p) => p.includes("29 prompts"))).toBe(true);
  });
});

describe("the judge", () => {
  const prompt = {
    id: 1,
    persona: "inventory manager",
    prompt: "What is running low at Punjab Grain?",
    expect: { tool: "list_products", arguments: { filter: "low_or_out", supplier: { contains: "punjab" } }, widget: null, alsoAcceptable: ["suggest_reorders"] },
    readOnly: true,
    runThroughConnector: true,
    note: "",
  };

  it("passes the expected tool with matching arguments, ignoring capitals and extra arguments", () => {
    expect(judge(prompt, { name: "list_products", input: { filter: "LOW_OR_OUT", supplier: "Punjab Grain Traders", page_size: 6 } }).verdict).toBe("pass");
  });

  it("separates wrong arguments, an acceptable overlap, a wrong tool and no tool at all", () => {
    expect(judge(prompt, { name: "list_products", input: { filter: "out", supplier: "Punjab" } })).toMatchObject({ verdict: "wrong_arguments" });
    expect(judge(prompt, { name: "suggest_reorders", input: {} }).verdict).toBe("overlap");
    expect(judge(prompt, { name: "list_suppliers", input: {} }).verdict).toBe("wrong_tool");
    expect(judge(prompt, null).verdict).toBe("no_tool");
  });

  it("says what did not match, in words", () => {
    expect(argumentMismatches({ a: "x", b: { contains: "yy" } }, { b: "zzz" })).toEqual(['a was not sent', 'b should contain "yy" but was "zzz"']);
  });

  it("makes the tool list the shape the Claude API wants, and a results table a person can read", () => {
    expect(toApiTools(tools)[0]).toEqual({ name: tools[0].name, description: tools[0].description, input_schema: tools[0].inputSchema });
    const table = resultsTable([{ prompt, verdict: "pass", detail: "", chose: "list_products" }]);
    expect(table).toContain("| 1 | inventory manager |");
    expect(table).toContain("Passed 1 of 1");
  });
});
