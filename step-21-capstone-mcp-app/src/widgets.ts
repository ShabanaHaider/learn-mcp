// The MCP Apps widgets (book chapter 20). Each widget is a self-contained HTML page,
// built from widgets/<name>/main.tsx by npm run build:widgets, and served here as a ui://
// resource with the MCP Apps type "text/html;profile=mcp-app". A tool points to its page with
// _meta.ui.resourceUri (see index.ts); the chat app reads the page, shows it in a sandboxed
// frame, and hands it the tool's result.
//
// FIXED screens (book lesson 20.10): the model picks one of four pages from the user's intent and the
// tool fills it with data. The model never writes HTML itself.
//
// Only standard helpers from @modelcontextprotocol/ext-apps/server are used, so the same pages
// work in Claude and ChatGPT. Hosts without MCP Apps simply ignore the pointer and show the
// tool's text answer instead (book lesson 20.9), which every tool still returns.
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_GZIP } from "./generated/widgets";

export type WidgetName = keyof typeof WIDGET_GZIP;

// The four screens. The address names NO company: the page is the same for everyone and holds no data. The
// data arrives later, from a tool call that is checked against the signed-in company.
export const WIDGETS = {
  "stock-table": {
    uri: "ui://stockroom-inventory/stock-table.html",
    title: "Stock table",
    description: "An interactive table of products with stock on hand, on order and reorder status, page by page, for list_products.",
  },
  "reorder-form": {
    uri: "ui://stockroom-inventory/reorder-form.html",
    title: "Reorder form",
    description: "A purchase-order form: pick a supplier, adjust suggested quantities, review and confirm, for open_reorder_form.",
  },
  "purchase-order": {
    uri: "ui://stockroom-inventory/purchase-order.html",
    title: "Purchase order card",
    description: "One purchase order: status timeline, supplier, lines and total, with Approve and Receive buttons, for show_purchase_order.",
  },
  "inventory-dashboard": {
    uri: "ui://stockroom-inventory/inventory-dashboard.html",
    title: "Inventory dashboard",
    description: "KPI cards (stock value, low and out of stock, open orders) and the items that need attention, for show_inventory_dashboard.",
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
