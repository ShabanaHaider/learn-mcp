// Step 01: a minimal remote MCP server on Cloudflare Workers.
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// The factory runs once for EVERY request and builds a brand-new server.
// Nothing from one request survives into the next, so callers can never see each other's data.
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

  // Tool 1: greet. The description and schema are written for the model, so it knows when to call it.
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Say a friendly hello to a person by name. Use this when the user asks you to greet or welcome someone.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The person's name, for example 'Ayesha'."),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      // Return a short text for the chat plus structured data a program can read.
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  // Tool 2: get_time. The timezone is optional; without one we answer in UTC.
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time. Optionally pass an IANA timezone such as 'Asia/Karachi' or 'Europe/London'; without one, the time is given in UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("An IANA timezone name, for example 'Asia/Karachi'. Leave out for UTC."),
      }),
      outputSchema: z.object({ timezone: z.string(), time: z.string(), iso: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();
      let time: string;
      try {
        time = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // A clear, recoverable error: the model can read it and try again with a valid name.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a valid IANA timezone. Try a name like "Asia/Karachi" or "America/New_York".`,
            },
          ],
        };
      }
      return {
        content: [{ type: "text", text: `It is ${time} (${zone}).` }],
        structuredContent: { timezone: zone, time, iso: now.toISOString() },
      };
    },
  );

  return server;
}

// The handler is created once, when the Worker starts. It holds no request data:
// it only receives each request at /mcp and calls the factory above.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
