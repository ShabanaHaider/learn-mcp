// TaskStatus (step 14): the screen for generate_sales_report. It shows a sales report being built
// (its stages and a REAL progress bar: orders read out of the orders the period has), and then the
// finished report: the totals, the best month, the top products and customers.
//
// Where the data comes from: the widget only knows the report's ID (from the tool's result: either
// the report_id, or the taskId of a task handle, which is the same ID). It then asks get_report_status
// every few seconds THROUGH THE HOST (app.callServerTool), with the person's own sign-in, so the server
// re-checks the company on every call: the widget can never see another company's report.
// Polling stops as soon as the figures are saved or the report has stopped.
//
// While the report is being built (before its figures are saved) the person can cancel it here: the
// button calls cancel_sales_report, which marks it cancelled and terminates the Workflow run.
import { useEffect, useRef, useState } from "react";
import { mount, niceDate, pkr, toOutcome, useStockroom, type ToolOutcome } from "../shared/stockroom-app";
import "./status.css";

interface Figures {
  currency: string;
  orders: number;
  units: number;
  revenue: number;
  complete_year: boolean;
  by_month: { month: string; orders: number; units: number; revenue: number }[];
  top_products: { product: string; orders: number; units: number; revenue: number }[];
  top_customers: { customer: string; orders: number; revenue: number }[];
  customers_buying: number;
  products_sold: number;
}
interface Report {
  report_id: string;
  label: string;
  months: number;
  period_start: string;
  period_end: string;
  stage: string;
  finished: boolean;
  orders_read: number;
  orders_total: number | null;
  size_confirmed: boolean | null;
  stop_reason: string | null;
  published_at: string | null;
  report: Figures | null;
}
// generate_sales_report (without tasks) and get_report_status both carry { report }.
interface Payload {
  report?: Report | null;
  report_id?: string;
}

const POLL_MS = 3000;
const MAX_POLLS = 200; // 10 minutes: then the screen says to ask in the chat instead
const CANCELLABLE = ["queued", "awaiting_confirmation", "reading", "awaiting_approval"];

// The ID to follow: from the report, a report_id, or a task handle's taskId.
function reportIdOf(outcome: ToolOutcome<Payload> | null): string | null {
  if (!outcome) return null;
  const id = outcome.data?.report?.report_id ?? outcome.data?.report_id ?? outcome.raw?.taskId;
  return typeof id === "string" && /^[0-9a-fA-F-]{36}$/.test(id) ? id : null;
}

// Stop asking once nothing more will change by itself (the figures are saved, or the report stopped).
const settled = (r: Report) => r.finished || r.stage === "awaiting_approval";

const month = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });

// The stages, in order, for the step list. The size question only appears for periods over 12 months.
function steps(r: Report): { label: string; state: "done" | "now" | "todo" | "stopped" }[] {
  const order = ["queued", "awaiting_confirmation", "reading", "awaiting_approval", "approved", "published"];
  const at = order.indexOf(r.stage);
  const list: { key: string; label: string }[] = [
    { key: "queued", label: "Count the orders" },
    ...(r.months > 12 ? [{ key: "awaiting_confirmation", label: `Confirm the ${r.months}-month size` }] : []),
    { key: "reading", label: "Read the orders, 50 at a time" },
    { key: "awaiting_approval", label: "Save the figures, wait for approval" },
    { key: "published", label: "Published" },
  ];
  return list.map((s) => {
    const i = order.indexOf(s.key);
    if (at === -1) return { label: s.label, state: "stopped" as const }; // cancelled, refused, failed...
    if (r.stage === "published" || i < at) return { label: s.label, state: "done" as const };
    if (i === at || (s.key === "published" && r.stage === "approved")) return { label: s.label, state: "now" as const };
    return { label: s.label, state: "todo" as const };
  });
}

function Progress({ r }: { r: Report }) {
  const total = r.orders_total ?? 0;
  const percent = r.report ? 100 : total > 0 ? Math.min(100, Math.round((r.orders_read / total) * 100)) : 0;
  const words = r.report
    ? `All ${r.report.orders.toLocaleString("en-US")} orders read`
    : total > 0
      ? `${r.orders_read.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} orders read`
      : r.stage === "reading"
        ? `${r.orders_read.toLocaleString("en-US")} orders read`
        : "Not started reading yet";
  return (
    <div className="progress-block">
      <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label="Orders read">
        <span style={{ width: `${percent}%` }} />
      </div>
      <p className="sub">
        {words} ({percent}%)
      </p>
    </div>
  );
}

function Finished({ r }: { r: Report }) {
  const f = r.report!;
  const best = [...f.by_month].sort((a, b) => b.revenue - a.revenue)[0];
  return (
    <>
      <div className="totals" aria-label="Report totals">
        <div>
          <span className="sub">Revenue</span>
          <strong>{pkr(f.revenue)}</strong>
        </div>
        <div>
          <span className="sub">Orders</span>
          <strong>{f.orders.toLocaleString("en-US")}</strong>
        </div>
        <div>
          <span className="sub">Units</span>
          <strong>{f.units.toLocaleString("en-US")}</strong>
        </div>
        <div>
          <span className="sub">Customers</span>
          <strong>{f.customers_buying}</strong>
        </div>
      </div>
      {best && f.orders > 0 ? (
        <p className="sub">
          Best month: {month(best.month)} ({pkr(best.revenue)}).{f.complete_year ? "" : " The period isn't over yet: figures to the day the report was built."}
        </p>
      ) : null}
      <div className="two-col">
        <div className="table-wrap">
          <table>
            <caption className="visually-hidden">Top products by revenue</caption>
            <thead>
              <tr>
                <th>Top products</th>
                <th className="num">Revenue</th>
              </tr>
            </thead>
            <tbody>
              {f.top_products.slice(0, 5).map((p) => (
                <tr key={p.product}>
                  <td>{p.product}</td>
                  <td className="num">{pkr(p.revenue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="table-wrap">
          <table>
            <caption className="visually-hidden">Top customers by revenue</caption>
            <thead>
              <tr>
                <th>Top customers</th>
                <th className="num">Revenue</th>
              </tr>
            </thead>
            <tbody>
              {f.top_customers.slice(0, 5).map((c) => (
                <tr key={c.customer}>
                  <td>{c.customer}</td>
                  <td className="num">{pkr(c.revenue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

function headline(r: Report): string {
  switch (r.stage) {
    case "queued":
      return r.size_confirmed ? "Confirmed. Starting to read the orders." : "Starting…";
    case "awaiting_confirmation":
      return r.size_confirmed === null
        ? `Waiting for your answer: this report covers ${r.months} months. Answer the question in the chat.`
        : "Answer received, checking it…";
    case "reading":
      return "Reading the orders…";
    case "awaiting_approval":
      return "Built. Waiting for a company admin to approve it (approve_report).";
    case "approved":
      return "Approved, publishing…";
    case "published":
      return `Published${r.published_at ? ` on ${niceDate(r.published_at.slice(0, 10))}` : ""}.`;
    case "cancelled":
      return "Cancelled.";
    default:
      return `Stopped (${r.stage}).`;
  }
}

function TaskStatus() {
  const stockroom = useStockroom<Payload>("task-status");
  const { app, outcome, connectError } = stockroom;
  const [report, setReport] = useState<Report | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const polls = useRef(0);
  const id = report?.report_id ?? reportIdOf(outcome);

  // The first look: the report that came with the tool's result, if it has one.
  useEffect(() => {
    if (outcome?.data?.report) setReport(outcome.data.report);
  }, [outcome]);

  // Then ask get_report_status every few seconds until the report has settled.
  useEffect(() => {
    if (!app || !id || (report && settled(report))) return;
    const timer = setTimeout(async () => {
      polls.current += 1;
      if (polls.current > MAX_POLLS) {
        setProblem("This is taking a while. Ask in the chat for the report's status.");
        return;
      }
      try {
        const result = toOutcome<Payload>(await app.callServerTool({ name: "get_report_status", arguments: { report_id: id } }));
        if (result.isError || !result.data?.report) setProblem(result.text || "The report's status couldn't be read.");
        else {
          setProblem(null);
          setReport(result.data.report);
        }
      } catch (error) {
        setProblem(`The report's status couldn't be read: ${String(error)}`);
      }
    }, report ? POLL_MS : 500);
    return () => clearTimeout(timer);
  }, [app, id, report]);

  async function cancel() {
    if (!app || !id) return;
    setBusy(true);
    const result = toOutcome<{ stage: string }>(await app.callServerTool({ name: "cancel_sales_report", arguments: { report_id: id } }));
    setBusy(false);
    setConfirming(false);
    if (result.isError) setProblem(result.text);
    else {
      polls.current = 0;
      setReport((r) => (r ? { ...r, stage: "cancelled", finished: true, stop_reason: "You cancelled this report." } : r));
    }
  }

  let body;
  if (connectError) body = <p className="notice error">This screen only works inside a chat app such as Claude or ChatGPT.</p>;
  else if (outcome?.isError) body = <p className="notice error" role="alert">{outcome.text || "Something went wrong."}</p>;
  else if (!report) body = <p className="notice" aria-live="polite">{id ? "Loading the report's status…" : "Starting the report…"}</p>;
  else {
    const stopped = report.finished && report.stage !== "published";
    body = (
      <>
        <p className={`notice ${stopped ? "error" : report.stage === "published" ? "good" : ""}`} aria-live="polite">
          {headline(report)}
          {stopped && report.stop_reason ? ` ${report.stop_reason}` : ""}
        </p>
        {!report.report && !stopped ? <Progress r={report} /> : null}
        <ol className="steps" aria-label="Stages">
          {steps(report).map((s) => (
            <li key={s.label} className={s.state}>
              <span aria-hidden="true">{s.state === "done" ? "✓" : s.state === "now" ? "●" : s.state === "stopped" ? "–" : "○"}</span> {s.label}
              <span className="visually-hidden"> ({s.state})</span>
            </li>
          ))}
        </ol>
        {report.report ? <Finished r={report} /> : null}
        {CANCELLABLE.includes(report.stage) ? (
          <div className="row">
            <span className="spacer" />
            {confirming ? (
              <>
                <span className="sub">Stop building this report?</span>
                <button onClick={() => setConfirming(false)} disabled={busy}>
                  Keep it
                </button>
                <button className="danger" onClick={cancel} disabled={busy}>
                  {busy ? "Cancelling…" : "Yes, cancel"}
                </button>
              </>
            ) : (
              <button onClick={() => setConfirming(true)}>Cancel report</button>
            )}
          </div>
        ) : null}
      </>
    );
  }

  return (
    <main className="card">
      <header>
        <h1>Sales report{report ? `: ${report.label}` : ""}</h1>
        {report ? (
          <p className="sub">
            {niceDate(report.period_start)} to {niceDate(report.period_end)} · {report.months} month(s) · ID {report.report_id.slice(0, 8)}
          </p>
        ) : null}
      </header>
      {problem ? (
        <p className="notice error" role="alert">
          {problem}
        </p>
      ) : null}
      {body}
    </main>
  );
}

mount(<TaskStatus />);
