// Step 07: Stockroom's sales server, multi-tenant by design.
// What changed since step 06:
//   - one TENANT CONTEXT per request (tenant.ts): company, user, role, tier and database,
//     resolved from the verified token, the membership table and the tenant directory, and
//     passed to every tool and resource. No tool takes a company or user ID as input.
//   - a TENANT ROUTER (db.ts): shared-tier companies use the shared database, an enterprise
//     company its own dedicated database. The tools call forTenant() and never know which.
//   - per-company settings, cached in Workers KV under org:<orgId>:settings (settings.ts)
//   - company tools (companies.ts): list_my_companies, get_company_settings,
//     update_company_settings, invite_member and remove_member (the last three admins only)
//   - a resource, stockroom://company/settings, whose address names no company
//   - people in several companies pick one when they connect (/select-company in pages.ts)
// Kept from step 06: describe_schema, answer_business_question, compare_designs, list_orders,
// get_sales_summary, create_order and list_company_members (admins only).
import { zodReady } from "./zod-first"; // must stay the first import: see zod-first.ts
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { auth, MCP_RESOURCE } from "./auth";
import { resolveTenant, type TenantContext } from "./tenant";
import { acceptInvitePage, consentPage, selectCompanyPage, signInPage } from "./pages";
import { forTenant, type Row } from "./db";
import { getSettings, updateSettings, type CompanySettings } from "./settings";
import { CompanyActionError, inviteMember, listMembers, listMyCompanies, removeMember } from "./companies";
import {
  createOrder,
  decodeCursor,
  listOrders,
  OrderInputError,
  salesSummary,
  SUMMARY_GROUPS,
} from "./orders";
import {
  answerQuestion,
  COMPARISON_NAMES,
  COMPARISONS,
  companyHasData,
  describeSchema,
  QUESTION_NAMES,
  QUESTIONS,
} from "./sales";

// A recoverable error the model can act on (fix the input and call again).
function inputError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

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
  "`npm run db:seed <their email>` in the step-06 folder; then ask again.";

// A database failure becomes a clear, recoverable error instead of a crash. The log line names
// the tool, the company and Postgres's error code, never the error's text or detail: those can
// quote row values ("Key (org_id, order_no)=(...)"), and rows never go into logs (lesson 19.10).
// Every log line carries the company and the request (lesson 18.12), and nothing else of the data.
function databaseError(tool: string, tenant: TenantContext, error: unknown) {
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "unknown";
  console.error(JSON.stringify({ event: "database_error", tool, orgId: tenant.orgId, requestId: tenant.requestId, code }));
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

// A refusal for someone whose role doesn't allow the action. Recoverable: the model should tell
// the person to ask an admin, not retry.
function forbidden(action: string, tenant: TenantContext) {
  return inputError(
    `Forbidden (403): only company admins can ${action}, and your role is ${tenant.role}. ` +
      "Ask an admin of your company. Don't retry this call.",
  );
}

function settingsText(s: CompanySettings): string {
  const month = new Date(Date.UTC(2026, s.fiscal_year_start_month - 1, 1)).toLocaleString("en-US", { month: "long", timeZone: "UTC" });
  return (
    `- currency: ${s.currency}\n- fiscal year starts: ${month} (month ${s.fiscal_year_start_month})\n` +
    `- sales threshold (a "large" order): ${s.sales_threshold.toLocaleString("en-US")} ${s.currency}\n` +
    `- last changed: ${s.updated_at ?? "never (these are the defaults)"}`
  );
}

const settingsSchema = z.object({
  currency: z.string(),
  fiscal_year_start_month: z.number(),
  sales_threshold: z.number(),
  updated_at: z.string().nullable(),
});

// Builds the server for one request. The tenant context was resolved before we got here (see
// handleMcp below) and arrives in ctx.authInfo, so every tool and resource works for that one
// company only. It is the ONLY source of the company: no tool input can change it.
function createServer(ctx: McpRequestContext): McpServer {
  const tenant = ctx.authInfo?.extra?.tenant as TenantContext | undefined;
  // handleMcp never calls the MCP handler without a tenant, so this is a programming error.
  if (!tenant) throw new Error("createServer was called without a tenant context");

  const server = new McpServer({ name: "learn-mcp-step-07", version: "1.0.0" });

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
        const tables = await forTenant(tenant, (db) => describeSchema(db, tenant.orgId));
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
        return databaseError("describe_schema", tenant, error);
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
        const { rows, hasData } = await forTenant(tenant, async (db) => ({
          rows: await answerQuestion(db, question, {
            orgId: tenant.orgId,
            startDate: start_date ?? null,
            endDate: end_date ?? null,
            limit,
          }),
          hasData: await companyHasData(db, tenant.orgId),
        }));
        const title = QUESTIONS[question].title;
        const period = { start_date: start_date ?? null, end_date: end_date ?? null };
        const periodText = start_date || end_date ? `from ${start_date ?? "the start"} to ${end_date ?? "the latest order"}` : "all time";
        const text = hasData
          ? `${title}, ${periodText} (amounts in PKR):\n${rowsAsText(rows)}`
          : NO_DATA_HINT;
        return { content: [{ type: "text", text }], structuredContent: { question, title, period, rows } };
      } catch (error) {
        return databaseError("answer_business_question", tenant, error);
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
        const { comparison, hasData } = await forTenant(tenant, async (db) => ({
          comparison: await COMPARISONS[question](db, tenant.orgId),
          hasData: await companyHasData(db, tenant.orgId),
        }));
        const text =
          `Flat spreadsheet (sample import):\n${rowsAsText(comparison.flat)}\n\n` +
          `Normalized tables (your company):\n${hasData ? rowsAsText(comparison.normalized) : NO_DATA_HINT}\n\n` +
          `Differences:\n${comparison.differences.map((d) => `- ${d}`).join("\n")}`;
        return { content: [{ type: "text", text }], structuredContent: { question, ...comparison } };
      } catch (error) {
        return databaseError("compare_designs", tenant, error);
      }
    },
  );

  // ---- list_orders -----------------------------------------------------------------
  server.registerTool(
    "list_orders",
    {
      title: "List orders, page by page",
      description:
        "List the user's company's sales orders, newest first, one page at a time. Each order shows its number, date, customer, city, " +
        "items, units and total in PKR. Optional filters: start_date and end_date (YYYY-MM-DD, inclusive), customer (part of the customer's " +
        "name or email) and product (part of a product name: orders that include it). Every page also says how many orders match in total " +
        "and their combined value. If next_cursor is not null there are more orders: call again with the same filters and cursor set to it. " +
        "Use this to look up or show particular orders; for totals and rankings use get_sales_summary instead of paging through everything.",
      inputSchema: z.object({
        start_date: isoDate.optional().describe("First day, YYYY-MM-DD. Leave out for no start limit."),
        end_date: isoDate.optional().describe("Last day, YYYY-MM-DD. Leave out for no end limit."),
        customer: z.string().trim().min(1).max(100).optional().describe("Only orders whose customer's name or email contains this text."),
        product: z.string().trim().min(1).max(100).optional().describe("Only orders that include a product whose name contains this text."),
        page_size: z.number().int().min(1).max(50).default(10).describe("Orders per page, 1 to 50. Defaults to 10."),
        cursor: z.string().max(200).optional().describe("next_cursor from the previous page. Leave out for the first page."),
      }),
      outputSchema: z.object({
        orders: z.array(rowSchema),
        next_cursor: z.string().nullable(),
        matching_orders: z.number(),
        matching_total_pkr: z.number(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ start_date, end_date, customer, product, page_size, cursor }) => {
      if (start_date && end_date && start_date > end_date) {
        return inputError(`start_date (${start_date}) is after end_date (${end_date}). Swap them and try again.`);
      }
      const position = cursor ? decodeCursor(cursor) : null;
      if (cursor && !position) {
        return inputError("That cursor isn't valid. Call list_orders again without a cursor to start from the first page.");
      }
      try {
        const page = await forTenant(tenant, (db) =>
          listOrders(
            db,
            { orgId: tenant.orgId, startDate: start_date ?? null, endDate: end_date ?? null, customer: customer ?? null, product: product ?? null },
            page_size,
            position,
          ),
        );
        const text =
          page.matching_orders === 0
            ? "No orders match those filters."
            : `${page.matching_orders} order(s) match, worth ${page.matching_total_pkr.toLocaleString("en-US")} PKR in total. ` +
              `This page has ${page.orders.length}:\n${rowsAsText(page.orders)}\n` +
              (page.next_cursor ? `More orders: call again with cursor "${page.next_cursor}".` : "That is the last page.");
        return { content: [{ type: "text", text }], structuredContent: { ...page } };
      } catch (error) {
        return databaseError("list_orders", tenant, error);
      }
    },
  );

  // ---- get_sales_summary -------------------------------------------------------------
  server.registerTool(
    "get_sales_summary",
    {
      title: "Sales totals by month, product, customer or category",
      description:
        "Total the user's company's sales for a period, grouped by month, product, customer or category: orders, units and revenue (PKR) " +
        "per group, plus the grand total for the whole period. Months are newest first; the other groups are ranked by revenue. " +
        "limit says how many groups to return (the grand total always covers everything). Dates are YYYY-MM-DD and inclusive; " +
        "for example 'this year' in December 2026 is start_date 2026-01-01, end_date 2026-12-31. Use this for totals, trends and " +
        "rankings; never add up pages of list_orders.",
      inputSchema: z.object({
        group_by: z.enum(SUMMARY_GROUPS).describe("How to group the totals: month, product, customer or category."),
        start_date: isoDate.optional().describe("First day, YYYY-MM-DD. Leave out for no start limit."),
        end_date: isoDate.optional().describe("Last day, YYYY-MM-DD. Leave out for no end limit."),
        limit: z.number().int().min(1).max(36).default(12).describe("How many groups to return, 1 to 36. Defaults to 12."),
      }),
      outputSchema: z.object({
        group_by: z.string(),
        period: z.object({ start_date: z.string().nullable(), end_date: z.string().nullable() }),
        groups: z.array(rowSchema),
        total: rowSchema,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ group_by, start_date, end_date, limit }) => {
      if (start_date && end_date && start_date > end_date) {
        return inputError(`start_date (${start_date}) is after end_date (${end_date}). Swap them and try again.`);
      }
      try {
        const { groups, total } = await forTenant(tenant, (db) =>
          salesSummary(db, group_by, { orgId: tenant.orgId, startDate: start_date ?? null, endDate: end_date ?? null, limit }),
        );
        const period = { start_date: start_date ?? null, end_date: end_date ?? null };
        const periodText = start_date || end_date ? `from ${start_date ?? "the start"} to ${end_date ?? "the latest order"}` : "all time";
        const text =
          Number(total.orders ?? 0) === 0
            ? `No sales ${periodText}.`
            : `Sales by ${group_by}, ${periodText} (PKR). Grand total: ${Number(total.revenue_pkr).toLocaleString("en-US")} PKR ` +
              `from ${total.orders} orders.\n${rowsAsText(groups)}`;
        return { content: [{ type: "text", text }], structuredContent: { group_by, period, groups, total } };
      } catch (error) {
        return databaseError("get_sales_summary", tenant, error);
      }
    },
  );

  // ---- create_order ---------------------------------------------------------------
  server.registerTool(
    "create_order",
    {
      title: "Create a sales order",
      description:
        "Record a new sales order for the user's company: one customer and one or more products with quantities. " +
        "The customer is given by email or exact name, each product by its exact name. Prices are NOT taken from the request: " +
        "each line is charged at the product's current list price, copied in by the database. The order number (SO-...) is assigned " +
        "automatically and the date defaults to today. Everything is saved together or not at all. If a customer or product isn't " +
        "found, the error lists the valid names; fix the request and call again. Confirm the customer, products and quantities " +
        "with the user before calling, and call it once per order (a repeated call creates a second order).",
      inputSchema: z.object({
        customer: z.string().trim().min(1).max(120).describe("The customer's email or exact name, for example Hassan Wholesale."),
        items: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(120).describe("The exact product name, for example Basmati Rice 5kg."),
              quantity: z.number().int().min(1).max(10000).describe("How many units, 1 to 10,000."),
            }),
          )
          .min(1)
          .max(25)
          .refine(
            (items) => new Set(items.map((i) => i.product.trim().toLowerCase())).size === items.length,
            "Each product may appear only once: add the quantities together into one line.",
          )
          .describe("The order lines, 1 to 25, each product once."),
        order_date: isoDate.optional().describe("The order date, YYYY-MM-DD. Leave out for today. Can't be in the future."),
      }),
      outputSchema: z.object({
        order_no: z.string(),
        order_date: z.string(),
        customer: z.object({ name: z.string(), email: z.string(), city: z.string() }),
        lines: z.array(
          z.object({ product: z.string(), quantity: z.number(), unit_price_pkr: z.number(), line_total_pkr: z.number() }),
        ),
        total_pkr: z.number(),
      }),
      // It adds a row and changes nothing that exists (not destructive), but calling it twice
      // makes two orders (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, items, order_date }) => {
      // Pakistan is ahead of UTC, so "today" there can be tomorrow in UTC: allow one day of slack.
      const latest = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      if (order_date && (order_date > latest || order_date < "2000-01-01")) {
        return inputError(`order_date ${order_date} isn't allowed: use a date between 2000-01-01 and today.`);
      }
      try {
        const order = await forTenant(tenant, (db) => createOrder(db, tenant.orgId, { customer, items, orderDate: order_date ?? null }), {
          write: true,
        });
        const text =
          `Created order ${order.order_no} on ${order.order_date} for ${order.customer.name} (${order.customer.city}):\n` +
          order.lines.map((l) => `- ${l.product}: ${l.quantity} x ${l.unit_price_pkr} = ${l.line_total_pkr} PKR`).join("\n") +
          `\nTotal: ${order.total_pkr.toLocaleString("en-US")} PKR.`;
        console.log(JSON.stringify({ event: "order_created", orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId })); // no row values in logs
        return { content: [{ type: "text", text }], structuredContent: { ...order } };
      } catch (error) {
        if (error instanceof OrderInputError) return inputError(`${error.message} Nothing was saved.`);
        return databaseError("create_order", tenant, error);
      }
    },
  );

  // ==== Step 07: companies, members and settings ====================================
  // Every one of these works on the caller's own company, from the tenant context. None takes
  // a company or user ID: to work in another company, the person reconnects and picks it.

  // ---- list_my_companies --------------------------------------------------------
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the signed-in user belongs to, with their role in each, and which one this connection is working in " +
        "(current). This connection always works in exactly one company. To work in another company, the user must disconnect " +
        "and reconnect Stockroom in their app and choose that company when asked; no tool can switch companies.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: z.string(), joined_at: z.string(), current: z.boolean() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const companies = await listMyCompanies(tenant);
      const current = companies.find((c) => c.current)?.name ?? "your company";
      const text =
        `You belong to ${companies.length} company(ies):\n` +
        companies.map((c) => `- ${c.name} (${c.role})${c.current ? "  <- this connection" : ""}`).join("\n") +
        `\nThis connection works in ${current} only.` +
        (companies.length > 1 ? " To work in another one, reconnect Stockroom in your app and choose it when asked." : "");
      return { content: [{ type: "text", text }], structuredContent: { companies } };
    },
  );

  // ---- get_company_settings -----------------------------------------------------
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Show the user's company's settings: its reporting currency, the month its financial year starts, and its sales threshold " +
        "(orders at or above it count as large). Any member may read them. Use this before answering questions that depend on " +
        "the company's financial year or currency.",
      inputSchema: z.object({}),
      outputSchema: z.object({ settings: settingsSchema, from: z.enum(["cache", "database"]) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const { settings, from } = await getSettings(tenant);
        return { content: [{ type: "text", text: `Your company's settings:\n${settingsText(settings)}` }], structuredContent: { settings, from } };
      } catch (error) {
        return databaseError("get_company_settings", tenant, error);
      }
    },
  );

  // ---- update_company_settings: admins only -------------------------------------
  server.registerTool(
    "update_company_settings",
    {
      title: "Change company settings",
      description:
        "Change one or more of the user's company's settings: currency (a three-letter code such as PKR or USD), " +
        "fiscal_year_start_month (1 = January ... 7 = July) and sales_threshold (orders at or above it count as large). " +
        "Leave out a setting to keep it. Only company admins may do this; for members it returns a 403 error, so don't retry it " +
        "for them. Confirm the new values with the user before calling.",
      inputSchema: z
        .object({
          currency: z
            .string()
            .trim()
            .regex(/^[A-Za-z]{3}$/, "Use a three-letter currency code, such as PKR or USD.")
            .optional()
            .describe("Three-letter ISO currency code, for example PKR."),
          fiscal_year_start_month: z.number().int().min(1).max(12).optional().describe("The month the financial year starts, 1 to 12."),
          sales_threshold: z
            .number()
            .min(0)
            .max(1_000_000_000)
            .optional()
            .describe("Orders at or above this total count as large. 0 to 1,000,000,000."),
        })
        .refine((v) => v.currency !== undefined || v.fiscal_year_start_month !== undefined || v.sales_threshold !== undefined, {
          message: "Give at least one setting to change.",
        }),
      outputSchema: z.object({ settings: settingsSchema }),
      // It overwrites the old values (so "destructive"), and the same call twice gives the same result.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ currency, fiscal_year_start_month, sales_threshold }) => {
      if (tenant.role !== "admin") return forbidden("change the company's settings", tenant);
      try {
        const settings = await updateSettings(tenant, { currency: currency?.toUpperCase(), fiscal_year_start_month, sales_threshold });
        console.log(JSON.stringify({ event: "settings_updated", orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId }));
        return {
          content: [{ type: "text", text: `Saved. Your company's settings are now:\n${settingsText(settings)}` }],
          structuredContent: { settings },
        };
      } catch (error) {
        return databaseError("update_company_settings", tenant, error);
      }
    },
  );

  // ---- list_company_members: admins only ----------------------------------------
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the signed-in user's company, with each person's name, email, role (admin or member) and join date. " +
        "Only company admins may use this; for members it returns a 403 error, so don't retry it for them.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string(), joined_at: z.string() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      if (tenant.role !== "admin") return forbidden("list the company's members", tenant);
      const members = await listMembers(tenant);
      const text =
        `Your company has ${members.length} member(s):\n` +
        members.map((m) => `- ${m.name} <${m.email}> | ${m.role} | joined ${m.joined_at.slice(0, 10)}`).join("\n");
      return { content: [{ type: "text", text }], structuredContent: { members } };
    },
  );

  // ---- invite_member: admins only -----------------------------------------------
  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to the company",
      description:
        "Invite a person, by email, to join the user's company as a member or an admin. Returns an invitation link that works for " +
        "48 hours: give it to the user to send to that person. The person opens it, signs in or creates an account with that same " +
        "email, and joins; then they connect Stockroom and choose this company. Inviting the same email again replaces the old link. " +
        "Only company admins may invite; for members it returns a 403 error.",
      inputSchema: z.object({
        email: z.email().max(200).describe("The email address of the person to invite."),
        role: z.enum(["member", "admin"]).default("member").describe("Their role in the company. Defaults to member."),
      }),
      outputSchema: z.object({
        email: z.string(),
        role: z.string(),
        company: z.string(),
        expires_at: z.string(),
        accept_link: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ email, role }) => {
      if (tenant.role !== "admin") return forbidden("invite people", tenant);
      try {
        const invitation = await inviteMember(tenant, email, role);
        console.log(JSON.stringify({ event: "member_invited", orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId }));
        const text =
          `Invitation for ${invitation.email} to join ${invitation.company} as ${invitation.role}, valid until ${invitation.expires_at}.\n` +
          `Send them this link: ${invitation.accept_link}\n` +
          "They sign in (or create an account) with that email, then connect Stockroom and choose this company.";
        return { content: [{ type: "text", text }], structuredContent: { ...invitation } };
      } catch (error) {
        if (error instanceof CompanyActionError) return inputError(error.message);
        throw error;
      }
    },
  );

  // ---- remove_member: admins only -----------------------------------------------
  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from the company",
      description:
        "Remove a person, by email, from the user's company. They lose access on their very next request, in every app they " +
        "connected, and any open invitation for them is cancelled. Their own personal company is not touched. Admins can't remove " +
        "themselves. Only company admins may do this; for members it returns a 403 error. This can't be undone with a tool (they " +
        "would need a new invitation), so confirm the person's email with the user before calling.",
      inputSchema: z.object({
        email: z.email().max(200).describe("The email address of the member to remove."),
      }),
      outputSchema: z.object({ removed: z.object({ name: z.string(), email: z.string(), role: z.string(), joined_at: z.string() }) }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email }) => {
      if (tenant.role !== "admin") return forbidden("remove people", tenant);
      try {
        const removed = await removeMember(tenant, email);
        console.log(JSON.stringify({ event: "member_removed", orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId }));
        return {
          content: [{ type: "text", text: `Removed ${removed.name} <${removed.email}> (${removed.role}) from your company. Their next request will be refused.` }],
          structuredContent: { removed },
        };
      } catch (error) {
        if (error instanceof CompanyActionError) return inputError(error.message);
        throw error;
      }
    },
  );

  // ---- the company-settings resource --------------------------------------------
  // The address names NO company: "stockroom://company/settings" means "the caller's company",
  // resolved from the tenant context. So there is no URI anyone could edit to reach another
  // company's settings. The answer depends on who asks, so it must never be cached for others
  // (cacheScope "private").
  server.registerResource(
    "company-settings",
    "stockroom://company/settings",
    {
      title: "Company settings",
      description: "The signed-in user's company settings (currency, fiscal year start month, sales threshold), as JSON.",
      mimeType: "application/json",
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    async (uri) => {
      const { settings } = await getSettings(tenant);
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(settings) }] };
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
    // One ID per request: it goes into every log line and into the envelope of any background
    // work this request starts (later steps).
    const requestId = crypto.randomUUID();
    let tenant: TenantContext | null;
    try {
      tenant = await resolveTenant(claims, requestId);
    } catch (error) {
      // The membership table or the tenant directory couldn't be read. Refuse (fail closed)
      // rather than guess which company or database this request is for.
      console.error(JSON.stringify({ event: "tenant_unresolved", requestId, error: String(error) }));
      return Response.json(
        { jsonrpc: "2.0", error: { code: -32603, message: "The server couldn't check your company right now. Try again shortly." }, id: null },
        { status: 503 },
      );
    }
    if (!tenant) {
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
        clientId: tenant.clientId,
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
        expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
        resource: new URL(MCP_RESOURCE),
        extra: { tenant },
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
    if (request.method === "GET" && pathname === "/select-company") return selectCompanyPage();
    if (request.method === "GET" && pathname === "/accept-invite") return acceptInvitePage();
    if (request.method === "GET" && pathname === "/") {
      return new Response("Stockroom sales MCP server (step 07). Connect it in Claude or ChatGPT using the /mcp address.\n");
    }
    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
