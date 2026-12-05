// SalesChart: the screen for get_sales_summary. A bar chart of revenue per month, product,
// customer or category, with the grand total on top. The buttons regroup the same period by
// calling get_sales_summary again through the host (app.callServerTool); the server re-checks
// the company on every call. A "Table" button shows the same numbers as a table, so nothing is
// told by colour or shape alone (accessibility).
import { useEffect, useState } from "react";
import { mount, niceDate, pkr, Shell, toOutcome, useStockroom } from "../shared/stockroom-app";
import "./chart.css";

type Row = Record<string, string | number | null>;
type GroupBy = "month" | "product" | "customer" | "category";
interface Summary {
  group_by: GroupBy;
  period: { start_date: string | null; end_date: string | null };
  groups: Row[];
  total: Row;
}

const GROUPS: { id: GroupBy; label: string }[] = [
  { id: "month", label: "By month" },
  { id: "product", label: "By product" },
  { id: "customer", label: "By customer" },
  { id: "category", label: "By category" },
];

// "2026-11" becomes "Nov 2026".
function groupLabel(groupBy: GroupBy, label: unknown): string {
  const text = String(label ?? "");
  if (groupBy === "month" && /^\d{4}-\d{2}$/.test(text)) {
    return new Date(`${text}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });
  }
  return text;
}

// Short amounts for the bar ends: 1.2M, 345K.
function compact(n: number): string {
  return n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });
}

function periodText(p: Summary["period"]): string {
  if (!p.start_date && !p.end_date) return "All time";
  return `${p.start_date ? niceDate(p.start_date) : "The start"} to ${p.end_date ? niceDate(p.end_date) : "the latest order"}`;
}

function Bars({ summary }: { summary: Summary }) {
  const [hover, setHover] = useState<number | null>(null);
  // Months come newest first; a chart over time reads better oldest at the top.
  const rows = summary.group_by === "month" ? [...summary.groups].reverse() : summary.groups;
  const max = Math.max(1, ...rows.map((r) => Number(r.revenue_pkr ?? 0)));
  const grand = Number(summary.total.revenue_pkr ?? 0) || 1;
  return (
    <div role="list" aria-label={`Revenue ${GROUPS.find((g) => g.id === summary.group_by)?.label.toLowerCase()}`}>
      {rows.map((r, n) => {
        const revenue = Number(r.revenue_pkr ?? 0);
        const share = Math.round((revenue / grand) * 1000) / 10;
        const name = groupLabel(summary.group_by, r.label);
        const detail = `${name}: ${pkr(revenue)}, ${share}% of the total, ${r.orders} order(s), ${Number(r.units).toLocaleString("en-US")} units`;
        return (
          <div
            key={`${r.label}`}
            role="listitem"
            tabIndex={0}
            aria-label={detail}
            className="bar-row"
            onMouseEnter={() => setHover(n)}
            onMouseLeave={() => setHover(null)}
            onFocus={() => setHover(n)}
            onBlur={() => setHover(null)}
          >
            <span className="bar-name" title={name}>{name}</span>
            <span className="bar-track">
              <span className="bar" style={{ width: `${Math.max(0.5, (revenue / max) * 85)}%` /* 85%: room for the value at the tip */ }} />
              <span className="bar-value">{compact(revenue)}</span>
            </span>
            {hover === n ? (
              <span className="tooltip" role="tooltip">
                <strong>{name}</strong>
                <br />
                {pkr(revenue)} · {share}% of total
                <br />
                {r.orders} order(s) · {Number(r.units).toLocaleString("en-US")} units
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function SummaryTable({ summary }: { summary: Summary }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">{GROUPS.find((g) => g.id === summary.group_by)?.label.replace("By ", "").replace(/^./, (c) => c.toUpperCase())}</th>
            <th scope="col" className="num">Orders</th>
            <th scope="col" className="num">Units</th>
            <th scope="col" className="num">Revenue</th>
          </tr>
        </thead>
        <tbody>
          {summary.groups.map((r) => (
            <tr key={`${r.label}`}>
              <td>{groupLabel(summary.group_by, r.label)}</td>
              <td className="num">{r.orders}</td>
              <td className="num">{Number(r.units).toLocaleString("en-US")}</td>
              <td className="num">{pkr(r.revenue_pkr)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SalesChart() {
  const stockroom = useStockroom<Summary>("Stockroom sales chart");
  const { app, input, outcome } = stockroom;
  const [summary, setSummary] = useState<Summary | null>(null);
  const [asTable, setAsTable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (outcome?.data) setSummary(outcome.data);
  }, [outcome]);

  async function regroup(groupBy: GroupBy) {
    if (!app || !summary || groupBy === summary.group_by) return;
    setBusy(true);
    setProblem(null);
    try {
      // Same period and limit the model chose; only the grouping changes.
      const { group_by: _old, ...rest } = input ?? {};
      const result = toOutcome<Summary>(
        await app.callServerTool({ name: "get_sales_summary", arguments: { ...rest, group_by: groupBy } }),
      );
      if (result.isError || !result.data) {
        setProblem(result.text || "That view couldn't be loaded.");
        return;
      }
      setSummary(result.data);
      app
        .updateModelContext({ content: [{ type: "text", text: `The user switched the sales chart to sales by ${groupBy}.\n${result.text}` }] })
        .catch(() => undefined);
    } catch (error) {
      setProblem(`That view couldn't be loaded: ${String(error)}`);
    } finally {
      setBusy(false);
    }
  }

  const view = summary ? { ...stockroom, outcome: { data: summary, text: "", isError: false } } : stockroom;
  return (
    <Shell title="Sales" subtitle={summary ? periodText(summary.period) : undefined} stockroom={view}>
      {(s) => (
        <>
          <div className="totals">
            <div>
              <span className="sub">Revenue</span>
              <strong>{pkr(s.total.revenue_pkr)}</strong>
            </div>
            <div>
              <span className="sub">Orders</span>
              <strong>{Number(s.total.orders ?? 0).toLocaleString("en-US")}</strong>
            </div>
          </div>
          <div className="row" style={{ marginTop: 0, marginBottom: 10 }} role="group" aria-label="Group the sales">
            {GROUPS.map((g) => (
              <button key={g.id} aria-pressed={s.group_by === g.id} disabled={busy} onClick={() => regroup(g.id)}>
                {g.label}
              </button>
            ))}
            <span className="spacer" />
            <button aria-pressed={asTable} onClick={() => setAsTable(!asTable)}>
              Table
            </button>
          </div>
          {Number(s.total.orders ?? 0) === 0 ? (
            <p className="notice">No sales in this period.</p>
          ) : asTable ? (
            <SummaryTable summary={s} />
          ) : (
            <Bars summary={s} />
          )}
          {busy ? <p className="notice" aria-live="polite">Loading…</p> : null}
          {problem ? <p className="notice error" role="alert">{problem}</p> : null}
          {s.groups.length < Number(s.total.orders ?? 0) && s.group_by !== "month" ? (
            <p className="sub">Showing the top {s.groups.length}, ranked by revenue. The totals above cover everything.</p>
          ) : null}
        </>
      )}
    </Shell>
  );
}

mount(<SalesChart />);
