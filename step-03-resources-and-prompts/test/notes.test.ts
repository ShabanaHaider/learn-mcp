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

// ---------------------------------------------------------------------------
// Step 03: resources and the prompt. Same /mcp endpoint, different methods.
// ---------------------------------------------------------------------------

type RpcReply = { result?: Record<string, unknown>; error?: { code: number; message: string } };

// Sends any MCP request (resources/list, resources/read, prompts/get...) and returns the reply.
// The Mcp-Name header must repeat the resource's uri or the prompt's name from the body.
async function callMethod(method: string, params: Record<string, unknown>, mcpName?: string): Promise<RpcReply> {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...(mcpName ? { "Mcp-Name": mcpName } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
        ...params,
      },
    }),
  });
  return (await response.json()) as RpcReply;
}

describe("notes as resources", () => {
  it("lists a new note as a note:// resource and reads its text", async () => {
    const created = await callTool("create_note", { customer: "Multan Mart", kind: "meeting", text: "Agreed a trial order." });
    const id = created.result.structuredContent?.id as string;
    const uri = `note://${id}`;

    const listed = await callMethod("resources/list", {});
    const uris = (listed.result?.resources as { uri: string }[]).map((r) => r.uri);
    expect(uris).toContain(uri);

    const read = await callMethod("resources/read", { uri }, uri);
    const contents = read.result?.contents as { uri: string; text: string }[];
    expect(contents[0].uri).toBe(uri);
    expect(contents[0].text).toContain("Agreed a trial order.");
  });

  it("returns an error, not a crash, for a missing or malformed note address", async () => {
    const missing = "note://00000000-0000-4000-8000-000000000000";
    const gone = await callMethod("resources/read", { uri: missing }, missing);
    expect(gone.error).toBeDefined();

    const bad = await callMethod("resources/read", { uri: "note://not-an-id" }, "note://not-an-id");
    expect(bad.error).toBeDefined();
  });
});

describe("summarize_notes prompt", () => {
  it("is listed, and builds a message that points the model at the notes tools", async () => {
    const listed = await callMethod("prompts/list", {});
    const names = (listed.result?.prompts as { name: string }[]).map((p) => p.name);
    expect(names).toContain("summarize_notes");

    const got = await callMethod(
      "prompts/get",
      { name: "summarize_notes", arguments: { customer: "Karachi Foods", kind: "call" } },
      "summarize_notes",
    );
    const messages = got.result?.messages as { role: string; content: { text: string } }[];
    expect(messages[0].role).toBe("user");
    expect(messages[0].content.text).toContain("Karachi Foods");
    expect(messages[0].content.text).toContain("list_notes");
  });

  it("works with no arguments at all", async () => {
    const got = await callMethod("prompts/get", { name: "summarize_notes", arguments: {} }, "summarize_notes");
    const messages = got.result?.messages as { content: { text: string } }[];
    expect(messages[0].content.text).toContain("all the notes");
  });
});
