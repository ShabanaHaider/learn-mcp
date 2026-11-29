// Tests for the notes tools. They run inside Cloudflare's real Workers runtime, with a
// local, empty KV namespace standing in for NOTES, and call /mcp the way Claude or ChatGPT would.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";
let nextId = 1;

type ToolReply = {
  result: {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
  };
};

// Sends one tools/call request to /mcp and returns the JSON-RPC reply.
async function callTool(name: string, args: Record<string, unknown>): Promise<ToolReply> {
  const id = nextId++;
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
  return (await response.json()) as ToolReply;
}

describe("notes tools", () => {
  it("creates a note, then a separate request reads it back from KV", async () => {
    const created = await callTool("create_note", {
      customer: "Karachi Foods",
      kind: "call",
      text: "Called Ali, wants a price list on Friday.",
    });
    expect(created.result.isError).toBeFalsy();
    const id = created.result.structuredContent?.id as string;

    // A brand-new request, so the note can only come from KV, not from memory.
    const read = await callTool("get_note", { id });
    expect(read.result.structuredContent?.customer).toBe("Karachi Foods");
    expect(read.result.structuredContent?.text).toBe("Called Ali, wants a price list on Friday.");

    const list = await callTool("list_notes", {});
    const ids = (list.result.structuredContent?.notes as { id: string }[]).map((n) => n.id);
    expect(ids).toContain(id);
  });

  it("deletes a note, and a second delete says it is not found", async () => {
    const created = await callTool("create_note", { customer: "Lahore Traders", kind: "email", text: "Sent catalogue." });
    const id = created.result.structuredContent?.id as string;

    const deleted = await callTool("delete_note", { id });
    expect(deleted.result.structuredContent?.deleted).toBe(true);

    const again = await callTool("delete_note", { id });
    expect(again.result.isError).toBe(true);
    expect(again.result.content[0].text).toContain("list_notes");
  });

  it("returns a recoverable error for an unknown note id", async () => {
    const reply = await callTool("get_note", { id: "00000000-0000-4000-8000-000000000000" });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("Call list_notes");
  });

  it("rejects bad input before touching KV", async () => {
    const badKind = await callTool("create_note", { customer: "Karachi Foods", kind: "gossip", text: "Hi" });
    expect(badKind.result.isError).toBe(true);
    const badId = await callTool("get_note", { id: "note-1" });
    expect(badId.result.isError).toBe(true);
  });
});
