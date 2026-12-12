// TopProducts: the screen for show_top_products. A ranked list with a revenue bar and the share of
// total sales for each product. Product names come from company data, so they are drawn as React text only.
import { mount, niceDate, pkr, Shell, useStockroom } from "../shared/stockroom-app";
import "../shared/dashboard.css";

type Row = Record<string, string | number | null>;
interface Top {
  period: { start_date: string | null; end_date: string | null };
  groups: Row[];
  total: Row;
}

const compact = (v: number) => v.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });

function TopProducts() {
  const stockroom = useStockroom<Top>("Stockroom top products");
  const data = stockroom.outcome?.data;
  const sub = data
    ? !data.period.start_date && !data.period.end_date
      ? "All time"
      : `${data.period.start_date ? niceDate(data.period.start_date) : "The start"} to ${data.period.end_date ? niceDate(data.period.end_date) : "the latest order"}`
    : undefined;
  return (
    <Shell title="Top products" subtitle={sub} stockroom={stockroom}>
      {(d) => {
        if (d.groups.length === 0 || Number(d.total.orders ?? 0) === 0) return <p className="notice">No sales in this period.</p>;
        const max = Math.max(1, ...d.groups.map((r) => Number(r.revenue_pkr ?? 0)));
        const grand = Number(d.total.revenue_pkr ?? 0) || 1;
        return (
          <div role="list" aria-label="Products ranked by revenue">
            {d.groups.map((r, i) => {
              const revenue = Number(r.revenue_pkr ?? 0);
              const share = Math.round((revenue / grand) * 1000) / 10;
              const name = String(r.label ?? "");
              return (
                <div className="rank" role="listitem" key={`${name}-${i}`} aria-label={`${i + 1}. ${name}: ${pkr(revenue)}, ${share}% of sales`}>
                  <span className="pos">{i + 1}</span>
                  <span className="name" title={name}>{name}</span>
                  <span className="track">
                    <span className="fill" style={{ width: `${Math.max(1, (revenue / max) * 70)}%` }} />
                    <span className="val">{compact(revenue)} · {share}%</span>
                  </span>
                </div>
              );
            })}
          </div>
        );
      }}
    </Shell>
  );
}

mount(<TopProducts />);
