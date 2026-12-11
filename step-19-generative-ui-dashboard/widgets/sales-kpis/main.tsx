// SalesKpis: the screen for show_sales_kpis. Four headline cards for a period. Every value is drawn
// as React text (never as HTML), so nothing a customer typed can run as code (book lesson 20.7).
import { mount, niceDate, pkr, Shell, useStockroom } from "../shared/stockroom-app";
import "../shared/dashboard.css";

type Row = Record<string, string | number | null>;
interface Kpis {
  period: { start_date: string | null; end_date: string | null };
  total: Row;
}

function periodText(p: Kpis["period"]): string {
  if (!p.start_date && !p.end_date) return "All time";
  return `${p.start_date ? niceDate(p.start_date) : "The start"} to ${p.end_date ? niceDate(p.end_date) : "the latest order"}`;
}

const n = (v: unknown) => Number(v ?? 0).toLocaleString("en-US");

function SalesKpis() {
  const stockroom = useStockroom<Kpis>("Stockroom sales KPIs");
  const data = stockroom.outcome?.data;
  return (
    <Shell title="Sales at a glance" subtitle={data ? periodText(data.period) : undefined} stockroom={stockroom}>
      {(d) =>
        Number(d.total.orders ?? 0) === 0 ? (
          <p className="notice">No sales in this period.</p>
        ) : (
          <div className="kpis" role="list">
            <div className="kpi main" role="listitem"><span className="sub">Revenue</span><strong>{pkr(d.total.revenue_pkr)}</strong></div>
            <div className="kpi" role="listitem"><span className="sub">Orders</span><strong>{n(d.total.orders)}</strong></div>
            <div className="kpi" role="listitem"><span className="sub">Units sold</span><strong>{n(d.total.units)}</strong></div>
            <div className="kpi" role="listitem"><span className="sub">Average order</span><strong>{pkr(d.total.average_order_value_pkr)}</strong></div>
          </div>
        )
      }
    </Shell>
  );
}

mount(<SalesKpis />);
