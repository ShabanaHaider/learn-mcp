// A DELIBERATELY BAD tool, kept only for comparison with create_note in index.ts.
// It is never registered on the server, so Claude and ChatGPT never see it.
// See tool-design-comparison.md for why each choice below causes wrong calls.
import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadNoteTool(server: McpServer): void {
  server.registerTool(
    "notes", // vague name: is it for reading, saving or deleting?
    {
      // No title and no description: the model has to guess what this does.
      inputSchema: z.object({
        action: z.string(), // any text: "add", "save", "remove", "please delete"...
        data: z.any(), // anything at all, of any size
      }),
      // No outputSchema and no annotations: the host can't tell a delete from a read.
    },
    async ({ action, data }) => {
      if (action === "add") {
        await env.NOTES.put(String(Date.now()), JSON.stringify(data));
        return { content: [{ type: "text", text: "ok" }] }; // "ok" what? Which id?
      }
      if (action === "delete") {
        await env.NOTES.delete(String(data));
        return { content: [{ type: "text", text: "ok" }] }; // says ok even if nothing was there
      }
      throw new Error("bad action"); // opaque: the model doesn't learn the valid actions
    },
  );
}
