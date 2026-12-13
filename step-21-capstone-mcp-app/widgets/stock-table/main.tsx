// StockTable: the screen for list_products. Products with stock on hand, on order, reorder point and a status
// badge, out-of-stock and low items first. The filter buttons and Next / Previous call list_products again
// THROUGH THE HOST (app.callServerTool), with the person's own token, so the server re-checks the company.
// Every value is drawn as React text (never as HTML), so a product name can't run as code (book lesson 20.7).
import { useEffect, useState } from "react";
import { count, money, mount, Shell, toOutcome, useStockroom, type ToolOutcome } from "../shared/stockroom-app";
import "../shared/inventory.css";

interface Product {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  on_order: number;
  reorder_point: number;
  status: "ok" | "low" | "out";
  supplier: string;
  unit_cost: number | null; // null for staff: costs are shown to managers only
  stock_value: number | null;
}
interface Page {
  products: Product[];
  matching_products: number;
  low_count: number;
  out_count: number;
  next_cursor: string | null;
  currency: string;
}
type Filter = "all" | "low_or_out" | "out";

function StockTable() {
  const stockroom = useStockroom<Page>("Stockroom stock table");
  const { app, input, outcome } = stockroom;
  const [shown, setShown] = useState<ToolOutcome<Page> | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [cursors, setCursors] = useState<string[]>([]); // the cursors of the pages before this one
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (outcome) setShown(outcome);
    if (input?.filter === "low_or_out" || input?.filter === "out") setFilter(input.filter);
  }, [outcome, input]);

  async function load(next: { filter: Filter; cursor?: string }) {
    if (!app) return;
    setBusy(true);
    try {
      const args: Record<string, unknown> = { filter: next.filter };
      if (typeof input?.search === "string") args.search = input.search;
      if (typeof input?.supplier === "string") args.supplier = input.supplier;
      if (next.cursor) args.cursor = next.cursor;
      setShown(toOutcome<Page>(await app.callServerTool({ name: "list_products", arguments: args })));
    } finally {
      setBusy(false);
    }
  }

  const view = { ...stockroom, outcome: shown };
  const data = shown?.data;
  return (
    <Shell
      title="Stock levels"
      subtitle={data ? `${count(data.matching_products)} products · ${data.out_count} out of stock · ${data.low_count} low` : undefined}
      stockroom={view}
    >
      {(d) => {
        // The server sends null costs to staff; the Value column is then left out.
        const costs = d.products.length === 0 || d.products[0].stock_value !== null;
        return (
        <>
          <div className="filters" role="group" aria-label="Which products">
            {(["all", "low_or_out", "out"] as Filter[]).map((f) => (
              <button
                key={f}
                aria-pressed={filter === f}
                disabled={busy}
                onClick={() => {
                  setFilter(f);
                  setCursors([]);
                  setCursor(undefined);
                  void load({ filter: f });
                }}
              >
                {f === "all" ? "All" : f === "low_or_out" ? "Low or out" : "Out of stock"}
              </button>
            ))}
          </div>
          {d.products.length === 0 ? (
            <p className="notice">No products match.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Product</th>
                    <th scope="col" className="num">On hand</th>
                    <th scope="col" className="num">On order</th>
                    <th scope="col" className="num">Reorder at</th>
                    <th scope="col">Status</th>
                    <th scope="col">Supplier</th>
                    {costs ? <th scope="col" className="num">Value</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {d.products.map((p) => (
                    <tr key={p.sku}>
                      <td>
                        {p.name}
                        <div className="sub">{p.sku}</div>
                      </td>
                      <td className="num">
                        {count(p.on_hand)} <span className="sub">{p.unit}</span>
                      </td>
                      <td className="num">{count(p.on_order)}</td>
                      <td className="num">{count(p.reorder_point)}</td>
                      <td>
                        <span className={`badge ${p.status}`}>{p.status === "ok" ? "OK" : p.status === "low" ? "Low" : "Out"}</span>
                      </td>
                      <td className="items">{p.supplier}</td>
                      {costs ? <td className="num">{money(p.stock_value, d.currency)}</td> : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="row">
            <button
              disabled={busy || cursors.length === 0}
              onClick={() => {
                const previous = cursors.slice(0, -1);
                const back = cursors[cursors.length - 1] || undefined;
                setCursors(previous);
                setCursor(back);
                void load({ filter, cursor: back });
              }}
            >
              ← Previous
            </button>
            <span className="spacer" />
            <button
              disabled={busy || !d.next_cursor}
              onClick={() => {
                setCursors([...cursors, cursor ?? ""]);
                setCursor(d.next_cursor ?? undefined);
                void load({ filter, cursor: d.next_cursor ?? undefined });
              }}
            >
              Next →
            </button>
          </div>
        </>
        );
      }}
    </Shell>
  );
}

mount(<StockTable />);
