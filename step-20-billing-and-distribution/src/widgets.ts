// Step 09: the MCP Apps widgets (book chapter 20). Each widget is a self-contained HTML page,
// built from widgets/<name>/main.tsx by npm run build:widgets, and served here as a ui://
// resource with the MCP Apps type "text/html;profile=mcp-app". A tool points to its page with
// _meta.ui.resourceUri (see index.ts); the chat app reads the page, shows it in a sandboxed
// frame, and hands it the tool's result.
//
// This step builds FIXED screens (book lesson 20.10): the model picks one of three pages and
// fills it with data. It never writes HTML itself.
//
// Only standard helpers from @modelcontextprotocol/ext-apps/server are used, so the same pages
// work in Claude and ChatGPT. Hosts without MCP Apps simply ignore the pointer and show the
// tool's text answer instead (book lesson 20.9), which every tool still returns.
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_GZIP } from "./generated/widgets";

export type WidgetName = keyof typeof WIDGET_GZIP;

// The screens (three from step 09, plus step 14's task status). The address names NO company: the page is the same for everyone and holds
// no data. The data arrives later, from a tool call that is checked against the signed-in
// company.
export const WIDGETS = {
  "orders-table": {
    uri: "ui://stockroom/orders-table.html",
    title: "Orders table",
    description: "An interactive table of the company's orders, page by page, for list_orders.",
  },
  "sales-chart": {
    uri: "ui://stockroom/sales-chart.html",
    title: "Sales chart",
    description: "A bar chart of revenue by month, product, customer or category, for get_sales_summary.",
  },
  "order-form": {
    uri: "ui://stockroom/order-form.html",
    title: "Order form",
    description: "An order-entry form that creates the order with create_order, for open_order_form.",
  },
  // Step 14: the progress of a long-running sales report task, then the finished report.
  "task-status": {
    uri: "ui://stockroom/task-status.html",
    title: "Report task status",
    description: "The progress of a sales report task (stages and a progress bar), then the finished report, for generate_sales_report.",
  },
  // Step 19: the three dashboard screens. The model picks one by choosing show_sales_kpis, show_sales_trend or show_top_products.
  "sales-kpis": {
    uri: "ui://stockroom/sales-kpis.html",
    title: "Sales KPI cards",
    description: "Headline cards: revenue, orders, units and average order value for a period, for show_sales_kpis.",
  },
  "sales-trend": {
    uri: "ui://stockroom/sales-trend.html",
    title: "Sales trend chart",
    description: "A line chart of revenue per month, for show_sales_trend.",
  },
  "top-products": {
    uri: "ui://stockroom/top-products.html",
    title: "Top products",
    description: "A ranked list of best-selling products with revenue bars and share of sales, for show_top_products.",
  },
  // Step 20: the company's plan and usage. It shows NO checkout and no card field: an upgrade is a link to Stripe's own page.
  "plan-usage": {
    uri: "ui://stockroom/plan-usage.html",
    title: "Plan and usage",
    description: "The company's plan, a usage bar for this month and what an upgrade adds, for get_my_plan.",
  },
} as const satisfies Record<WidgetName, { uri: string; title: string; description: string }>;

// What goes in a tool's _meta so the chat app shows the widget with its result.
export function widgetMeta(name: WidgetName) {
  return { ui: { resourceUri: WIDGETS[name].uri } };
}

// The pages are stored gzip-compressed (see scripts/build-widgets.mjs); this turns one back into HTML.
async function unpackPage(gzipBase64: string): Promise<string> {
  const bytes = Uint8Array.from(atob(gzipBase64), (c) => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).text();
}

export function registerWidgets(server: McpServer): void {
  for (const name of Object.keys(WIDGETS) as WidgetName[]) {
    const widget = WIDGETS[name];
    registerAppResource(
      server,
      widget.title,
      widget.uri,
      { description: widget.description, mimeType: RESOURCE_MIME_TYPE },
      async () => ({
        contents: [
          {
            uri: widget.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: await unpackPage(WIDGET_GZIP[name]),
            _meta: {
              ui: {
                // The page loads nothing from the internet: every script and style is inside it.
                // An empty list tells the host to allow no outside sites at all.
                csp: { connectDomains: [], resourceDomains: [] },
                // Ask for the host's card border, so the widget sits in the chat like a card.
                prefersBorder: true,
              },
            },
          },
        ],
      }),
    );
  }
}
