// Step 17: tests for the structured logs (src/telemetry.ts). Two kinds:
//   - the pure part: what a "tool_call" log line may and may not contain
//   - the real part: call tools over MCP and read the log lines the Worker wrote
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { callTool, callToolRaw, connectAs, type Connected } from "./oauth";
import { orgOf } from "./db";
import { buildToolCallLog, errorTypeOf, span, withToolTelemetry } from "../src/telemetry";

describe("buildToolCallLog (pure)", () => {
  const base = { tool: "list_products", orgId: "org-a", userId: "user-1", requestId: "req-1", durationMs: 41.6, outcome: "ok" as const };

  it("has exactly the fields the OBSERVABILITY.md promises, and no arguments or results", () => {
    const line = buildToolCallLog(base);
    expect(Object.keys(line).sort()).toEqual(["durationMs", "event", "orgId", "outcome", "requestId", "tool", "userId"]);
    expect(line).toMatchObject({ event: "tool_call", durationMs: 42 });
  });

  it("never lets free text through: the reason is cleaned and the error type must look like a class name", () => {
    const line = buildToolCallLog({ ...base, outcome: "error", detail: 'password="hunter2" <script>', errorType: "Error: row (Hassan, 5000) violates" });
    expect(line.detail).not.toMatch(/[<>"]/);
    expect(line.errorType).toBe("UnknownError");
    expect(JSON.stringify(line)).not.toContain("Hassan");
  });

  it("keeps a clean reason code and a real error name, and never reports a negative time", () => {
    const line = buildToolCallLog({ ...base, outcome: "refused", detail: "rate_limited", errorType: "TypeError", durationMs: -5 });
    expect(line).toMatchObject({ detail: "rate_limited", errorType: "TypeError", durationMs: 0 });
  });

  it("errorTypeOf gives a class name, never the message", () => {
    expect(errorTypeOf(new TypeError("supplier Hassan Wholesale not found"))).toBe("TypeError");
    expect(errorTypeOf("a string")).toBe("UnknownError");
  });
});

describe("spans", () => {
  it("run the function and give back its result, with or without tracing", async () => {
    expect(await span("test.span", { "a.b": 1 }, async (set) => (set("c", true), 7))).toBe(7);
  });

  it("do not hide an error from the function", async () => {
    await expect(span("test.span", {}, async () => Promise.reject(new RangeError("boom")))).rejects.toThrow("boom");
  });

  it("withToolTelemetry logs ONE line even when the tool throws, and still throws", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(
      withToolTelemetry({ orgId: "o", userId: "u", requestId: "r" }, "some_tool", async () => {
        throw new TypeError("secret detail the log must not show");
      }),
    ).rejects.toThrow(TypeError);
    expect(errors).toHaveBeenCalledTimes(1);
    const line = JSON.parse(String(errors.mock.calls[0][0]));
    expect(line).toMatchObject({ event: "tool_call", tool: "some_tool", outcome: "error", errorType: "TypeError", detail: "exception" });
    expect(JSON.stringify(line)).not.toContain("secret detail");
    errors.mockRestore();
  });
});

describe("tool calls over MCP write the right log lines", () => {
  let hassan: Connected;
  beforeAll(async () => {
    hassan = await connectAs("Mr. Hassan", "hassan-logs@hassan-wholesale.example");
  });
  afterEach(() => vi.restoreAllMocks());

  // Collects every console line the Worker writes while fn runs, as text.
  async function captureLogs(fn: () => Promise<unknown>): Promise<string[]> {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")));
    }
    await fn();
    return lines;
  }
  const events = (lines: string[], name: string) =>
    lines.flatMap((l) => {
      try {
        const parsed = JSON.parse(l) as Record<string, unknown>;
        return parsed.event === name ? [parsed] : [];
      } catch {
        return [];
      }
    });

  it("a successful call writes one tool_call line: who, which company, how long, ok", async () => {
    const lines = await captureLogs(() => callTool(hassan.token, "list_products", {}));
    const calls = events(lines, "tool_call");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ tool: "list_products", outcome: "ok", orgId: orgOf(hassan.token), userId: hassan.userId });
    expect(typeof calls[0].durationMs).toBe("number");
    expect(String(calls[0].requestId)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("the request ID links the request line, the tool line and the response line", async () => {
    const lines = await captureLogs(() => callTool(hassan.token, "list_products", {}));
    const [call] = events(lines, "tool_call");
    expect(events(lines, "mcp_request").map((l) => l.requestId)).toContain(call.requestId);
    expect(events(lines, "mcp_response").map((l) => l.requestId)).toContain(call.requestId);
  });

  it("a tool that reports an error is logged as an error, with a reason code and no text of the error", async () => {
    const lines = await captureLogs(() => callTool(hassan.token, "create_purchase_order", { supplier: "Nobody At All", items: [{ product: "Nothing", quantity: 1 }] }));
    const [call] = events(lines, "tool_call");
    expect(call).toMatchObject({ tool: "create_purchase_order", outcome: "error", detail: "tool_reported_error" });
    expect(JSON.stringify(call)).not.toContain("Nobody At All");
  });

  it("a refused call (a confirmation is needed) is logged as such, not as an error", async () => {
    const lines = await captureLogs(() => callToolRaw(hassan.token, "update_company_settings", { currency: "USD" }));
    const [call] = events(lines, "tool_call");
    expect(call).toMatchObject({ tool: "update_company_settings" });
    expect(call.outcome).not.toBe("error");
  });

  it("arguments never reach the logs: a secret-looking search text appears in no line", async () => {
    const sentinel = "hunter2-SENTINEL-4471 for Zubair Khan";
    const lines = await captureLogs(() => callTool(hassan.token, "list_products", { search: `password=${sentinel}`.slice(0, 100) }));
    const everything = lines.join("\n");
    expect(events(lines, "tool_call")).toHaveLength(1);
    expect(everything).not.toContain("SENTINEL-4471");
    expect(everything).not.toContain("Zubair");
  });
});
