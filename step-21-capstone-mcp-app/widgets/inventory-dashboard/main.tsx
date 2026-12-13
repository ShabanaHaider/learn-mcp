// InventoryDashboard: the screen for show_inventory_dashboard. KPI cards and the items that need attention.
// Every value is drawn as React text (never as HTML).
import { count, money, mount, Shell, useStockroom } from "../shared/stockroom-app";
import "../shared/inventory.css";

interface Kpis {
  products: number;
  stock_value: number | null; // the three money figures are null for staff
  low_count: number;
  out_count: number;
  open_orders: number;
  open_order_value: number | null;
  awaiting_approval: number;
  received_last_30_days: number | null;
  attention: { name: string; sku: string; on_hand: number; on_order: number; reorder_point: number; status: string }[];
  currency: string;
}

function InventoryDashboard() {
  const stockroom = useStockroom<Kpis>("Stockroom inventory dashboard");
  return (
    <Shell title="Inventory at a glance" subtitle={stockroom.outcome?.data && stockroom.outcome.data.stock_value === null ? "As of now. Costs are shown to managers only." : "Stock valued at cost, as of now"} stockroom={stockroom}>
      {(d) =>
        d.products === 0 ? (
          <p className="notice">No products yet.</p>
        ) : (
          <>
            <div className="kpis" role="list">
              {d.stock_value !== null ? <div className="kpi main" role="listitem"><span className="sub">Stock value</span><strong>{money(d.stock_value, d.currency)}</strong></div> : null}
              <div className={`kpi${d.out_count ? " warn" : ""}`} role="listitem"><span className="sub">Out of stock</span><strong>{count(d.out_count)}</strong></div>
              <div className="kpi" role="listitem"><span className="sub">Low stock</span><strong>{count(d.low_count)}</strong></div>
              <div className="kpi" role="listitem"><span className="sub">Products</span><strong>{count(d.products)}</strong></div>
              <div className="kpi" role="listitem"><span className="sub">Open purchase orders</span><strong>{count(d.open_orders)}</strong>{d.open_order_value !== null ? <span className="sub">{money(d.open_order_value, d.currency)}</span> : null}</div>
              <div className={`kpi${d.awaiting_approval ? " warn" : ""}`} role="listitem"><span className="sub">Waiting for approval</span><strong>{count(d.awaiting_approval)}</strong></div>
              {d.received_last_30_days !== null ? <div className="kpi" role="listitem"><span className="sub">Received, last 30 days</span><strong>{money(d.received_last_30_days, d.currency)}</strong></div> : null}
            </div>
            <h2>Needs attention</h2>
            {d.attention.length === 0 ? (
              <p className="notice good">Every product is above its reorder point.</p>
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
                    </tr>
                  </thead>
                  <tbody>
                    {d.attention.map((a) => (
                      <tr key={a.sku}>
                        <td>{a.name}</td>
                        <td className="num">{count(a.on_hand)}</td>
                        <td className="num">{count(a.on_order)}</td>
                        <td className="num">{count(a.reorder_point)}</td>
                        <td><span className={`badge ${a.status}`}>{a.status === "out" ? "Out" : "Low"}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )
      }
    </Shell>
  );
}

mount(<InventoryDashboard />);
