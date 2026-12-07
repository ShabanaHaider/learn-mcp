// OrdersTable: the screen for list_orders. Shows one page of the company's orders as a table,
// with the matching count and value on top, and Next / Previous buttons that fetch other pages
// by calling list_orders again THROUGH THE HOST (app.callServerTool). The host sends that call
// to our server with the same signed-in connection, so the server re-checks the company every
// time: the widget can never ask for another company's orders.
import { useEffect, useState } from "react";
import { mount, niceDate, pkr, Shell, toOutcome, useStockroom } from "../shared/stockroom-app";

type Row = Record<string, string | number | null>;
interface OrderPage {
  orders: Row[];
  next_cursor: string | null;
  matching_orders: number;
  matching_total_pkr: number;
}

// The filters the model used, shown under the title so the person knows what they're seeing.
function describeFilters(input: Record<string, unknown> | null): string {
  if (!input) return "Newest first";
  const parts: string[] = [];
  if (input.customer) parts.push(`customer contains "${input.customer}"`);
  if (input.product) parts.push(`includes "${input.product}"`);
  if (input.start_date || input.end_date) {
    parts.push(`${input.start_date ? niceDate(input.start_date) : "the start"} to ${input.end_date ? niceDate(input.end_date) : "today"}`);
  }
  return parts.length ? `Newest first · ${parts.join(" · ")}` : "Newest first · all orders";
}

function OrdersTable() {
  const stockroom = useStockroom<OrderPage>("Stockroom orders table");
  const { app, input, outcome } = stockroom;
  // The page on screen. It starts as the tool's own result, then changes when the person pages.
  const [page, setPage] = useState<OrderPage | null>(null);
  // The cursors of the pages before this one, so Previous can go back.
  const [history, setHistory] = useState<(string | undefined)[]>([]);
  const [current, setCurrent] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (outcome?.data) {
      setPage(outcome.data);
      setHistory([]);
      setCurrent(typeof input?.cursor === "string" ? input.cursor : undefined);
    }
  }, [outcome]);

  async function load(cursor: string | undefined, nextHistory: (string | undefined)[]) {
    if (!app) return;
    setBusy(true);
    setProblem(null);
    try {
      // The same filters the model chose; only the cursor changes. No company is sent: the
      // server takes it from the signed-in connection.
      const { cursor: _old, ...filters } = input ?? {};
      const result = toOutcome<OrderPage>(
        await app.callServerTool({ name: "list_orders", arguments: { ...filters, ...(cursor ? { cursor } : {}) } }),
      );
      if (result.isError || !result.data) {
        setProblem(result.text || "The next page couldn't be loaded.");
        return;
      }
      setPage(result.data);
      setHistory(nextHistory);
      setCurrent(cursor);
      // Tell the model, quietly, which orders the person is now looking at (no chat message).
      // Not every host supports this, so a failure is ignored.
      const shown = result.data.orders.map((o) => o.order_no).join(", ");
      app
        .updateModelContext({ content: [{ type: "text", text: `The user paged the orders table; it now shows ${shown}.` }] })
        .catch(() => undefined);
    } catch (error) {
      setProblem(`The next page couldn't be loaded: ${String(error)}`);
    } finally {
      setBusy(false);
    }
  }

  const view = page ? { ...stockroom, outcome: { data: page, text: "", isError: false } } : stockroom;
  const pageNumber = history.length + 1;

  return (
    <Shell title="Orders" subtitle={describeFilters(input)} stockroom={view}>
      {(p) =>
        p.matching_orders === 0 ? (
          <p className="notice">No orders match these filters.</p>
        ) : (
          <>
            <div className="totals">
              <div>
                <span className="sub">Matching orders</span>
                <strong>{p.matching_orders.toLocaleString("en-US")}</strong>
              </div>
              <div>
                <span className="sub">Worth in total</span>
                <strong>{pkr(p.matching_total_pkr)}</strong>
              </div>
            </div>
            <div className="table-wrap">
              <table>
                <caption className="visually-hidden">Orders, page {pageNumber}</caption>
                <thead>
                  <tr>
                    <th scope="col">Order</th>
                    <th scope="col">Date</th>
                    <th scope="col">Customer</th>
                    <th scope="col">Items</th>
                    <th scope="col" className="num">Units</th>
                    <th scope="col" className="num">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {p.orders.map((o) => (
                    <tr key={String(o.order_no)}>
                      <td style={{ whiteSpace: "nowrap" }}>{o.order_no}</td>
                      <td style={{ whiteSpace: "nowrap" }}>{niceDate(o.order_date)}</td>
                      <td>
                        {o.customer}
                        <div className="sub">{o.city}</div>
                      </td>
                      <td className="items">{o.items}</td>
                      <td className="num">{Number(o.units).toLocaleString("en-US")}</td>
                      <td className="num">{pkr(o.total_pkr)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="row">
              <button disabled={busy || history.length === 0} onClick={() => load(history.at(-1), history.slice(0, -1))}>
                ← Previous
              </button>
              <span className="sub" aria-live="polite">
                {busy ? "Loading…" : `Page ${pageNumber}, ${p.orders.length} order(s)`}
              </span>
              <span className="spacer" />
              <button disabled={busy || !p.next_cursor} onClick={() => load(p.next_cursor ?? undefined, [...history, current])}>
                Next →
              </button>
            </div>
            {problem ? <p className="notice error" role="alert">{problem}</p> : null}
          </>
        )
      }
    </Shell>
  );
}

mount(<OrdersTable />);
