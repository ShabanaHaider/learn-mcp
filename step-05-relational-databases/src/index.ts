// Step 05: Stockroom's sales data, in Neon Postgres, behind sign-in.
// The notes tools of steps 2 to 4 (and their KV store) are gone: the server now answers
// business questions from a sales database designed in third normal form (see db/migrations).
//   - describe_schema: the tables, columns and keys, so the model can explain the design
//   - answer_business_question: one of ten named questions, each a fixed SQL query
//   - compare_designs: the same question on the old flat spreadsheet and on the 3NF tables
//   - list_company_members (admins only, from step 04)
// All of them are read-only, and all of them only see the signed-in user's company.
// Sign-in (Better Auth + D1) lives in auth.ts, the sign-in pages in pages.ts, "who is calling"
// in identity.ts, the database connection in db.ts and the SQL in sales.ts.
import { zodReady } from "./zod-first"; // must stay the first import: see zod-first.ts
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { auth, MCP_RESOURCE } from "./auth";
import { resolveIdentity, type Identity } from "./identity";
import { consentPage, signInPage } from "./pages";
import { withDb, type Row } from "./db";
import {
  answerQuestion,
  COMPARISON_NAMES,
  COMPARISONS,
  companyHasData,
  describeSchema,
  QUESTION_NAMES,
  QUESTIONS,
} from "./sales";

// A value in a result row: text, a number, or nothing.
const cell = z.union([z.string(), z.number(), z.null()]);
const rowSchema = z.record(z.string(), cell);

// A calendar date typed as YYYY-MM-DD. The regex rejects anything else before Postgres sees it.
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the form YYYY-MM-DD, for example 2026-11-30.");

// Turns rows into short text lines for the model, for example
// "- product: Basmati Rice 5kg | units: 120 | revenue_pkr: 230400".
function rowsAsText(rows: Row[]): string {
  if (rows.length === 0) return "(no rows)";
  return rows.map((r) => "- " + Object.entries(r).map(([k, v]) => `${k}: ${v ?? "none"}`).join(" | ")).join("\n");
}

// The same "no data yet" answer from every tool, so the model knows what to tell the person.
const NO_DATA_HINT =
  "Your company has no sales data yet. A company admin can load Stockroom's sample data with " +
  "`npm run db:seed <their email>` in the step-05 folder; then ask again.";

// A database failure becomes a clear, recoverable error instead of a crash. The details go to
// the Worker's logs (they may name tables or hosts), not to the model.
function databaseError(error: unknown) {
  console.error("database error", error);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: "The sales database could not be reached or returned an error. Try again in a moment; if it keeps failing, tell the user the server's database needs attention.",
      },
    ],
  };
}

// Builds the server for one request. The caller's identity was checked before we got here
// (see handleMcp below) and arrives in ctx.authInfo, so every tool works for that company only.
function createServer(ctx: McpRequestContext): McpServer {
  const who = ctx.authInfo?.extra?.identity as Identity | undefined;
  // handleMcp never calls the MCP handler without an identity, so this is a programming error.
  if (!who) throw new Error("createServer was called without a signed-in caller");

  const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });

  // ---- describe_schema ----------------------------------------------------------
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe Stockroom's sales database: its tables (categories, customers, products, orders, order_items), " +
        "each table's columns, primary keys, foreign keys, unique and check rules, and how many rows the user's company has in each. " +
        "Use this when the user asks how the data is organised, what a table or column means, how tables relate, " +
        "or why the design is normalized. It returns the design, not sales figures: use answer_business_question for those.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            name: z.string(),
            description: z.string().nullable(),
            yourRows: z.number(),
            columns: z.array(
              z.object({ name: z.string(), type: z.string(), required: z.boolean(), description: z.string().nullable() }),
            ),
            constraints: z.array(z.object({ name: z.string(), kind: z.string(), definition: z.string() })),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const tables = await withDb((db) => describeSchema(db, who.orgId));
        const text = tables
          .map(
            (t) =>
              `## ${t.name} (${t.yourRows} rows in your company)\n${t.description ?? ""}\n` +
              `Columns: ${t.columns.map((c) => `${c.name} ${c.type}${c.required ? "" : " (optional)"}`).join(", ")}\n` +
              `Rules:\n${t.constraints.map((c) => `- ${c.kind}: ${c.definition}`).join("\n")}`,
          )
          .join("\n\n");
        return { content: [{ type: "text", text }], structuredContent: { tables } };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  // ---- answer_business_question --------------------------------------------------
  const questionList = QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].title})`).join("; ");
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer a question about the user's company's sales from the database, by choosing one of ten fixed, reviewed questions: " +
        `${questionList}. ` +
        "Amounts are in Pakistani rupees (PKR). Optionally limit the period with start_date and end_date (YYYY-MM-DD, both inclusive); " +
        "for example 'last month' in December 2026 is start_date 2026-11-01, end_date 2026-11-30. " +
        "For inactive_customers, end_date is the 'as of' date (default today). " +
        "Use this for any sales figure; never guess numbers. If no listed question fits, say so instead of stretching one.",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which question to answer."),
        start_date: isoDate.optional().describe("First day of the period, YYYY-MM-DD. Leave out for no start limit."),
        end_date: isoDate.optional().describe("Last day of the period, YYYY-MM-DD. Leave out for no end limit."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("For top_products and best_customers: how many to return, 1 to 25. Defaults to 10."),
      }),
      outputSchema: z.object({
        question: z.string(),
        title: z.string(),
        period: z.object({ start_date: z.string().nullable(), end_date: z.string().nullable() }),
        rows: z.array(rowSchema),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question, start_date, end_date, limit }) => {
      if (start_date && end_date && start_date > end_date) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `start_date (${start_date}) is after end_date (${end_date}). Swap them and try again.` }],
        };
      }
      try {
        const { rows, hasData } = await withDb(async (db) => ({
          rows: await answerQuestion(db, question, {
            orgId: who.orgId,
            startDate: start_date ?? null,
            endDate: end_date ?? null,
            limit,
          }),
          hasData: await companyHasData(db, who.orgId),
        }));
        const title = QUESTIONS[question].title;
        const period = { start_date: start_date ?? null, end_date: end_date ?? null };
        const periodText = start_date || end_date ? `from ${start_date ?? "the start"} to ${end_date ?? "the latest order"}` : "all time";
        const text = hasData
          ? `${title}, ${periodText} (amounts in PKR):\n${rowsAsText(rows)}`
          : NO_DATA_HINT;
        return { content: [{ type: "text", text }], structuredContent: { question, title, period, rows } };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  // ---- compare_designs ------------------------------------------------------------
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet with the normalized design",
      description:
        "Run one question against the original flat sales spreadsheet (staging.flat_sales, the sample import with customer and product details " +
        "repeated on every row) and against the normalized 3NF tables, and report the differences and the anomalies the flat design causes. " +
        "Questions: customer_count (how many customers), customer_cities (customers whose name or city disagrees between rows), " +
        "revenue_by_customer (totals per customer), product_prices (products seen at several prices). " +
        "Use this when the user asks why the data was normalized, why the old spreadsheet gave odd answers, or what normal forms fix.",
      inputSchema: z.object({
        question: z.enum(COMPARISON_NAMES).describe("Which question to run on both designs."),
      }),
      outputSchema: z.object({
        question: z.string(),
        flat: z.array(rowSchema),
        normalized: z.array(rowSchema),
        differences: z.array(z.string()),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      try {
        const { comparison, hasData } = await withDb(async (db) => ({
          comparison: await COMPARISONS[question](db, who.orgId),
          hasData: await companyHasData(db, who.orgId),
        }));
        const text =
          `Flat spreadsheet (sample import):\n${rowsAsText(comparison.flat)}\n\n` +
          `Normalized tables (your company):\n${hasData ? rowsAsText(comparison.normalized) : NO_DATA_HINT}\n\n` +
          `Differences:\n${comparison.differences.map((d) => `- ${d}`).join("\n")}`;
        return { content: [{ type: "text", text }], structuredContent: { question, ...comparison } };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  // ---- list_company_members: admins only -------------------------------------
  // Shows a role check at work. The company is the caller's own (from the token), never an
  // argument, so even an admin can only ever see their own company's people.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the signed-in user's company, with each person's name, email, role (admin or member) and join date. " +
        "Only company admins may use this; for members it returns a 'not allowed' error, so don't retry it for them.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string(), joinedAt: z.string() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      if (who.role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text:
                "Forbidden (403): only company admins can list the company's members, and your role is member. " +
                "Ask an admin of your company if you need this list.",
            },
          ],
        };
      }
      const { results } = await env.AUTH_DB.prepare(
        `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
           FROM member m JOIN user u ON u.id = m.userId
          WHERE m.organizationId = ?
          ORDER BY m.createdAt
          LIMIT 100`,
      )
        .bind(who.orgId)
        .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
      const members = results.map((m) => ({ ...m, joinedAt: new Date(m.joinedAt).toISOString() }));
      const text =
        `Your company has ${members.length} member(s):\n` +
        members.map((m) => `- ${m.name} <${m.email}> | ${m.role} | joined ${m.joinedAt.slice(0, 10)}`).join("\n");
      return { content: [{ type: "text", text }], structuredContent: { members } };
    },
  );


  return server;
}

// The handler is created once, when the Worker starts. It holds no request data:
// for every request at /mcp it calls the factory above to build a fresh server.
if (!zodReady) throw new Error("zod failed to load");
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

// The locked door in front of /mcp. requireMcpAuth checks the access token's signature,
// issuer, audience (it must be for this server's /mcp), and expiry. With no token, or a bad
// one, it answers 401 with a WWW-Authenticate header pointing at
// /.well-known/oauth-protected-resource, which is how Claude and ChatGPT find the sign-in.
const handleMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const identity = await resolveIdentity(claims);
    if (!identity) {
      // A valid token, but the person is no longer a member of that company.
      return Response.json(
        {
          jsonrpc: "2.0",
          error: { code: -32001, message: "Forbidden: you are not a member of this company any more. Reconnect to sign in again." },
          id: null,
        },
        { status: 403 },
      );
    }
    const authorization = request.headers.get("Authorization") ?? "";
    return mcpHandler.fetch(request, {
      authInfo: {
        token: authorization.replace(/^(Bearer|DPoP)\s+/i, ""),
        clientId: identity.clientId,
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
        expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
        resource: new URL(MCP_RESOURCE),
        extra: { identity },
      },
    });
  },
  { resource: MCP_RESOURCE },
);

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") return handleMcp(request);
    // Some clients look for the sign-in server's details at the site root instead of under
    // the issuer's path (/api/auth). Answer both with the same document.
    if (pathname === "/.well-known/oauth-authorization-server") {
      return auth.handler(new Request(new URL("/.well-known/oauth-authorization-server/api/auth", request.url), request));
    }
    // Better Auth's own routes, plus the discovery documents clients read after a 401:
    // /.well-known/oauth-protected-resource and /.well-known/oauth-authorization-server.
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) return auth.handler(request);
    if (request.method === "GET" && pathname === "/sign-in") return signInPage();
    if (request.method === "GET" && pathname === "/consent") return consentPage();
    if (request.method === "GET" && pathname === "/") {
      return new Response("Stockroom sales MCP server (step 05). Connect it in Claude or ChatGPT using the /mcp address.\n");
    }
    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
