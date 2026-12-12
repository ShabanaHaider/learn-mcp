// SalesTrend: the screen for show_sales_trend. A line chart of revenue per month, drawn as plain SVG
// (no chart library, so the page stays small). The values are also listed as text for screen readers,
// and each point has a label, so the chart is not told by shape alone.
import { mount, niceDate, pkr, Shell, useStockroom } from "../shared/stockroom-app";
import "../shared/dashboard.css";

type Row = Record<string, string | number | null>;
interface Trend {
  period: { start_date: string | null; end_date: string | null };
  groups: Row[];
  total: Row;
}

const W = 520, H = 220, L = 46, R = 12, T = 12, B = 30;

const compact = (v: number) => v.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });
const monthName = (label: unknown) => {
  const t = String(label ?? "");
  return /^\d{4}-\d{2}$/.test(t)
    ? new Date(`${t}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "short", year: "2-digit", timeZone: "UTC" })
    : t;
};

function Line({ rows }: { rows: Row[] }) {
  // The server sends newest first; a trend reads left to right, oldest first.
  const pts = [...rows].reverse().map((r) => ({ label: monthName(r.label), value: Number(r.revenue_pkr ?? 0) }));
  const max = Math.max(1, ...pts.map((p) => p.value));
  const x = (i: number) => (pts.length === 1 ? (L + W - R) / 2 : L + (i * (W - L - R)) / (pts.length - 1));
  const y = (v: number) => T + (1 - v / max) * (H - T - B);
  const path = pts.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
  // Show at most about 6 month names along the bottom so they never overlap.
  const every = Math.max(1, Math.ceil(pts.length / 6));
  return (
    <svg className="trend-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Revenue per month, from ${pts[0]?.label} to ${pts[pts.length - 1]?.label}`}>
      <line className="axis" x1={L} y1={T} x2={L} y2={H - B} />
      <line className="axis" x1={L} y1={H - B} x2={W - R} y2={H - B} />
      <text className="tick" x={L - 6} y={T + 8} textAnchor="end">{compact(max)}</text>
      <text className="tick" x={L - 6} y={H - B} textAnchor="end">0</text>
      <path className="line" d={path} />
      {pts.map((p, i) => (
        <g key={i}>
          <circle className="dot" cx={x(i)} cy={y(p.value)} r={4} tabIndex={0} aria-label={`${p.label}: ${pkr(p.value)}`}>
            <title>{`${p.label}: ${pkr(p.value)}`}</title>
          </circle>
          {i % every === 0 || i === pts.length - 1 ? (
            <text className="tick" x={x(i)} y={H - B + 14} textAnchor="middle">{p.label}</text>
          ) : null}
        </g>
      ))}
    </svg>
  );
}

function SalesTrend() {
  const stockroom = useStockroom<Trend>("Stockroom sales trend");
  const data = stockroom.outcome?.data;
  const sub = data
    ? !data.period.start_date && !data.period.end_date
      ? "All months"
      : `${data.period.start_date ? niceDate(data.period.start_date) : "The start"} to ${data.period.end_date ? niceDate(data.period.end_date) : "the latest order"}`
    : undefined;
  return (
    <Shell title="Sales trend" subtitle={sub} stockroom={stockroom}>
      {(d) =>
        d.groups.length === 0 || Number(d.total.orders ?? 0) === 0 ? (
          <p className="notice">No sales in this period.</p>
        ) : (
          <>
            <div className="totals">
              <div><span className="sub">Revenue</span><strong>{pkr(d.total.revenue_pkr)}</strong></div>
              <div><span className="sub">Orders</span><strong>{Number(d.total.orders ?? 0).toLocaleString("en-US")}</strong></div>
            </div>
            <Line rows={d.groups} />
          </>
        )
      }
    </Shell>
  );
}

mount(<SalesTrend />);
