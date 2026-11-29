// Proves the server keeps no memory between requests: 20 people call greet at the
// same moment, and each must get back their own name, never someone else's.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

// Sends one tools/call request to /mcp, the same way Claude or ChatGPT would.
async function callTool(name: string, args: Record<string, unknown>, id: number) {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // Real clients always send Host; the test fetch does not, and the handler checks it.
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
        name,
        arguments: args,
      },
    }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    id: number;
    result: { structuredContent?: { greeting?: string }; isError?: boolean };
  };
}

describe("step 01 server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);

    // Promise.all sends all 20 at once and waits (await) until every reply is back.
    const replies = await Promise.all(names.map((name, i) => callTool("greet", { name }, i + 1)));

    replies.forEach((reply, i) => {
      expect(reply.id).toBe(i + 1);
      expect(reply.result.structuredContent?.greeting).toContain(`Hello, ${names[i]}!`);
      // No other customer's name may appear in this reply.
      for (const other of names) {
        if (other !== names[i]) {
          expect(reply.result.structuredContent?.greeting).not.toContain(`${other}!`);
        }
      }
    });
  });

  it("get_time returns a clear error for an unknown timezone", async () => {
    const reply = await callTool("get_time", { timezone: "Mars/Base" }, 99);
    expect(reply.result.isError).toBe(true);
  });
});
