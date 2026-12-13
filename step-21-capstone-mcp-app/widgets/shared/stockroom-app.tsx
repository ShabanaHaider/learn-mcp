// Shared by every Stockroom Inventory widget: connects to the chat app (the "host") with the standard MCP
// Apps API, follows its theme, and hands the widget the tool's input and result.
//
// Only @modelcontextprotocol/ext-apps is used here: no window.openai (ChatGPT-only) and nothing
// Claude-only, so the same widget works in Claude, ChatGPT and any other host that supports
// MCP Apps (book lesson 20.9).
import { useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import "./styles.css";

// What a tool call gives back: the short text for the model, and the structured data the
// widget draws. isError is set when the server refused or failed (a recoverable error).
export interface ToolOutcome<T> {
  data: T | null;
  text: string;
  isError: boolean;
  // Step 14: the whole result as the host gave it. A task-based tool's first answer is a task handle
  // (taskId, status) rather than structuredContent, and the TaskStatus widget reads the taskId from here.
  raw?: Record<string, unknown>;
}

interface CallResult {
  isError?: boolean;
  structuredContent?: unknown;
  content?: { type: string; text?: string }[];
}

export function toOutcome<T>(result: CallResult): ToolOutcome<T> {
  const text = (result.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
  return {
    data: result.isError ? null : ((result.structuredContent as T | undefined) ?? null),
    text,
    isError: !!result.isError,
    raw: result as Record<string, unknown>,
  };
}

// Applies the host's light or dark theme, its colours and fonts, and its safe-area padding
// (room for a phone's notch or the message box), so the widget looks like part of the chat.
function applyHostContext(ctx: McpUiHostContext | undefined) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
  const inset = ctx.safeAreaInsets;
  if (inset) {
    document.body.style.padding = `${inset.top}px ${inset.right}px ${inset.bottom}px ${inset.left}px`;
  }
}

export interface Stockroom<T> {
  app: App | null;
  // The arguments the model called the tool with (for example the filters of list_orders).
  input: Record<string, unknown> | null;
  // The tool's result, once it arrives. null while the tool is still running.
  outcome: ToolOutcome<T> | null;
  // Set when the widget couldn't talk to the host at all (for example opened outside a chat).
  connectError: string | null;
}

// One App per widget, connected once. Handlers are set BEFORE connect(), so the tool result is
// never missed if the host sends it straight away.
export function useStockroom<T>(name: string): Stockroom<T> {
  const [state, setState] = useState<Stockroom<T>>({ app: null, input: null, outcome: null, connectError: null });

  useEffect(() => {
    // autoResize: the frame's height follows the content, so there is no inner scrollbar.
    const app = new App({ name, version: "1.0.0" }, {}, { autoResize: true });
    app.ontoolinput = ({ arguments: args }) => setState((s) => ({ ...s, input: args ?? {} }));
    app.ontoolresult = (result) => setState((s) => ({ ...s, outcome: toOutcome<T>(result) }));
    app.ontoolcancelled = () =>
      setState((s) => ({ ...s, outcome: { data: null, text: "The request was cancelled.", isError: true, raw: {} } }));
    app.onhostcontextchanged = (ctx) => applyHostContext(ctx);
    app
      .connect()
      .then(() => {
        applyHostContext(app.getHostContext());
        setState((s) => ({ ...s, app }));
      })
      .catch((error: unknown) => setState((s) => ({ ...s, connectError: String(error) })));
  }, [name]);

  return state;
}

// Starts a widget: draws the React component into <div id="root">.
export function mount(node: ReactNode) {
  createRoot(document.getElementById("root")!).render(node);
}

// The frame for every widget: a title, an optional line under it, and the body. While the tool
// runs it shows "Loading", and a refused or failed call shows the server's own message.
export function Shell<T>(props: {
  title: string;
  subtitle?: string;
  stockroom: Stockroom<T>;
  children: (data: T) => ReactNode;
}) {
  const { outcome, connectError } = props.stockroom;
  let body: ReactNode;
  if (connectError) body = <p className="notice error">This screen only works inside a chat app such as Claude or ChatGPT.</p>;
  else if (!outcome) body = <p className="notice" aria-live="polite">Loading…</p>;
  else if (outcome.isError || !outcome.data) body = <p className="notice error" role="alert">{outcome.text || "Something went wrong."}</p>;
  else body = props.children(outcome.data);
  return (
    <main className="card">
      <header>
        <h1>{props.title}</h1>
        {props.subtitle ? <p className="sub">{props.subtitle}</p> : null}
      </header>
      {body}
    </main>
  );
}

// Amounts in the company's currency, with thousands separators: "1,234.5 USD".
export function money(value: unknown, currency: string): string {
  const n = Number(value ?? 0);
  return `${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

export const count = (v: unknown) => Number(v ?? 0).toLocaleString("en-US");

// "2026-11-30" becomes "30 Nov 2026"; anything else is shown as it is.
export function niceDate(value: unknown): string {
  const text = String(value ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  return new Date(`${text}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}
