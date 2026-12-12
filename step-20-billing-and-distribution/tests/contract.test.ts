// Step 17: the CONTRACT test. It calls tools/list the way a client does and checks what the model
// will read: every tool's name, description, input schema and annotations.
//
// Why: a reworded description can make the model stop choosing a tool, and nothing in the code
// breaks. So the tool list is kept in evals/tools.snapshot.json (the same list the eval set is
// judged against). If the code and the snapshot differ, this test fails and tells you to run
// npm run evals:snapshot, look at the change in GitHub Desktop, then re-run npm run evals.
import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { callMethod, connectAs, type Connected } from "./oauth";
import { TOOL_POLICY } from "../src/security";

interface Tool {
  name: string;
  title?: string;
  description: string;
  inputSchema: { type: string; properties?: Record<string, unknown> };
  outputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
  _meta?: { ui?: { resourceUri?: string } };
}

// The same shape the snapshot file has: sorted by name, only the fields the model and the app read.
function canonical(tools: Tool[]): string {
  const keep = [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => Object.fromEntries((["name", "title", "description", "inputSchema", "outputSchema", "annotations", "_meta"] as const).filter((k) => k in t).map((k) => [k, t[k]])));
  return JSON.stringify({ tools: keep }, null, 2) + "\n";
}

let tools: Tool[];
beforeAll(async () => {
  const user: Connected = await connectAs("Contract Tester", "contract@hassan-wholesale.example");
  const reply = await callMethod(user.token, "tools/list", {});
  tools = (reply.result as unknown as { tools: Tool[] }).tools;
});

describe("tools/list contract", () => {
  it("matches the committed snapshot (evals/tools.snapshot.json)", () => {
    const live = canonical(tools);
    if (live !== env.TEST_TOOLS_SNAPSHOT) {
      // The marker lines let scripts/snapshot-tools.mjs pick the new list out of this message.
      throw new Error(
        "The tools the server offers are not the tools in evals/tools.snapshot.json. If you changed a tool on purpose: run npm run evals:snapshot, " +
          "review the change in GitHub Desktop, then run npm run evals to see whether the model still picks the right tools.\n" +
          `NEW_SNAPSHOT_START${live}NEW_SNAPSHOT_END`,
      );
    }
  });

  it("every tool has a description that tells the model WHEN to use it (at least 80 characters)", () => {
    for (const t of tools) expect(t.description.length, `${t.name}: description too short`).toBeGreaterThanOrEqual(80);
  });

  it("every tool says whether it only reads (readOnlyHint) and an app can tell what it may do", () => {
    for (const t of tools) expect(typeof t.annotations?.readOnlyHint, `${t.name}: readOnlyHint missing`).toBe("boolean");
  });

  it("a tool that changes data needs a write or admin scope: never the read scope", () => {
    for (const t of tools) {
      const rule = TOOL_POLICY[t.name];
      expect(rule, `${t.name} has no security rule`).toBeDefined();
      // (The other way round is allowed: a read-only tool may need admin, such as list_audit_log.)
      if (t.annotations?.readOnlyHint === false) expect(rule.scope, `${t.name} changes data but only needs ${rule.scope}`).not.toBe("stockroom:read");
    }
  });

  it("every security rule belongs to a tool that exists (no rule for a tool that was removed)", () => {
    const names = new Set(tools.map((t) => t.name));
    for (const name of Object.keys(TOOL_POLICY)) expect(names.has(name), `${name} has a rule but no tool`).toBe(true);
  });

  it("no tool takes a company or user ID as input: the company comes only from the verified token", () => {
    const forbidden = /^(org_?id|organi[sz]ation_?id|company_?id|tenant_?id|user_?id|account_?id)$/i;
    for (const t of tools) {
      for (const key of Object.keys(t.inputSchema.properties ?? {})) expect(key, `${t.name} takes ${key}`).not.toMatch(forbidden);
    }
  });

  it("tool names are plain snake_case and unique", () => {
    const names = tools.map((t) => t.name);
    for (const n of names) expect(n).toMatch(/^[a-z][a-z0-9_]{2,40}$/);
    expect(new Set(names).size).toBe(names.length);
  });
});
