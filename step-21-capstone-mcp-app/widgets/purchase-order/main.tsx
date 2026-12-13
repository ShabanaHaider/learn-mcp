// PurchaseOrder: the card for show_purchase_order, create_purchase_order and submit_po_draft. It shows the
// order's steps as a timeline, the supplier, each line and the total. Approve and Record payment (managers), Place and
// Receive (staff too) call the server's tools THROUGH THE HOST, with the person's own token: the server
// re-checks the company, the role and the status, so a button can never do more than the person may.
import { useEffect, useState } from "react";
import { money, mount, Shell, toOutcome, useStockroom, type ToolOutcome } from "../shared/stockroom-app";
import "../shared/inventory.css";

interface Line {
  product: string;
  sku: string;
  quantity: number;
  unit_cost: number | null; // null for staff: costs are shown to managers only
  line_total: number | null;
}
interface Order {
  po_no: string;
  status: "submitted" | "approved" | "placed" | "paid" | "received" | "cancelled";
  supplier: { name: string; email: string; lead_time_days: number };
  notes: string;
  created_at: string;
  approved_at: string | null;
  approved_automatically: boolean;
  placed_at: string | null;
  paid_at: string | null;
  received_at: string | null;
  cancelled_at: string | null;
  expected_by: string | null;
  lines: Line[];
  total: number | null;
}
interface Result {
  order: Order;
  currency: string;
  can_approve: boolean;
  can_place: boolean;
  can_pay: boolean;
  can_receive: boolean;
  already_submitted?: boolean;
}

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "");

function PurchaseOrderCard() {
  const stockroom = useStockroom<Result>("Stockroom purchase order");
  const { app, outcome } = stockroom;
  const [shown, setShown] = useState<ToolOutcome<Result> | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (outcome) setShown(outcome);
  }, [outcome]);

  async function act(tool: "approve_purchase_order" | "place_purchase_order" | "record_po_payment" | "receive_purchase_order", poNo: string) {
    if (!app) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = toOutcome<Result>(await app.callServerTool({ name: tool, arguments: { po_no: poNo } }));
      if (result.isError || !result.data) {
        setProblem(result.text || "That didn't work.");
        return;
      }
      setShown(result);
      // Tell the model quietly, so it doesn't offer to do the same thing again.
      app.updateModelContext({ content: [{ type: "text", text: `The user used the purchase-order card:\n${result.text}` }] }).catch(() => undefined);
    } catch (error) {
      setProblem(`That didn't work: ${String(error)}. Ask the assistant to show the order again before retrying.`);
    } finally {
      setBusy(false);
    }
  }

  const view = { ...stockroom, outcome: shown };
  const order = shown?.data?.order;
  return (
    <Shell title={order ? `Purchase order ${order.po_no}` : "Purchase order"} subtitle={order ? order.supplier.name : undefined} stockroom={view}>
      {(d) => {
        const o = d.order;
        // The server sends null costs to staff; the card then shows quantities only.
        const costs = o.total !== null;
        const steps = [
          { label: `Submitted ${day(o.created_at)}`, done: true },
          { label: o.approved_at ? `Approved ${day(o.approved_at)}${o.approved_automatically ? " (auto)" : ""}` : "Approved", done: !!o.approved_at },
          { label: o.placed_at ? `Placed ${day(o.placed_at)}` : "Placed with supplier", done: !!o.placed_at },
          { label: o.paid_at ? `Paid ${day(o.paid_at)}` : "Paid", done: !!o.paid_at },
          o.status === "cancelled"
            ? { label: `Cancelled ${day(o.cancelled_at)}`, done: true, cancelled: true }
            : { label: o.received_at ? `Received ${day(o.received_at)}` : o.expected_by ? `Expected by ${day(o.expected_by)}` : "Received", done: !!o.received_at },
        ];
        // What happens next, in plain words: approval, placing, paying and the delivery are separate steps.
        const next =
          o.status === "approved"
            ? `Next: place the order with ${o.supplier.name}, then click "Order placed with supplier".`
            : o.status === "placed"
              ? `Next: pay ${o.supplier.name}, then a manager clicks "Payment made".`
              : o.status === "paid"
                ? `Paid. Waiting for the delivery${o.expected_by ? `, expected by ${day(o.expected_by)}` : ""}. Click "Delivery received" when it arrives.`
                : null;
        return (
          <>
            {d.already_submitted ? <p className="notice">This draft had already been submitted; no second order was made.</p> : null}
            <p>
              <span className={`badge ${o.status}`}>{o.status === "submitted" ? "Waiting for approval" : o.status[0].toUpperCase() + o.status.slice(1)}</span>
            </p>
            <ol className="timeline" aria-label="Order progress">
              {steps.map((s, i) => (
                <li key={i} className={`${s.done ? "done" : ""} ${"cancelled" in s && s.cancelled ? "cancelled" : ""}`}>
                  {s.label}
                </li>
              ))}
            </ol>
            <dl className="facts">
              <dt>Supplier</dt>
              <dd>
                {o.supplier.name} ({o.supplier.email}), usually delivers in {o.supplier.lead_time_days} day(s)
              </dd>
              {o.notes ? (
                <>
                  <dt>Note</dt>
                  <dd>{o.notes}</dd>
                </>
              ) : null}
            </dl>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Product</th>
                    <th scope="col" className="num">Qty</th>
                    {costs ? <th scope="col" className="num">Unit cost</th> : null}
                    {costs ? <th scope="col" className="num">Line total</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {o.lines.map((l) => (
                    <tr key={l.sku}>
                      <td>
                        {l.product} <span className="sub">{l.sku}</span>
                      </td>
                      <td className="num">{l.quantity.toLocaleString("en-US")}</td>
                      {costs ? <td className="num">{money(l.unit_cost, d.currency)}</td> : null}
                      {costs ? <td className="num">{money(l.line_total, d.currency)}</td> : null}
                    </tr>
                  ))}
                  {costs ? (
                    <tr>
                      <td colSpan={3}>
                        <strong>Total</strong>
                      </td>
                      <td className="num">
                        <strong>{money(o.total, d.currency)}</strong>
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            {costs ? null : <p className="sub">Costs and totals are shown to managers only.</p>}
            {problem ? <p className="notice error" role="alert">{problem}</p> : null}
            {next ? <p className="sub">{next}</p> : null}
            {d.can_approve || d.can_place || d.can_pay || d.can_receive ? (
              <div className="row">
                <span className="spacer" />
                {d.can_approve ? (
                  <button className="primary" disabled={busy} onClick={() => act("approve_purchase_order", o.po_no)}>
                    {busy ? "Working…" : "Approve order"}
                  </button>
                ) : null}
                {d.can_place ? (
                  <button className="primary" disabled={busy} onClick={() => act("place_purchase_order", o.po_no)}>
                    {busy ? "Working…" : "Order placed with supplier"}
                  </button>
                ) : null}
                {d.can_pay ? (
                  <button className="primary" disabled={busy} onClick={() => act("record_po_payment", o.po_no)}>
                    {busy ? "Working…" : "Payment made"}
                  </button>
                ) : null}
                {d.can_receive ? (
                  <button className="primary" disabled={busy} onClick={() => act("receive_purchase_order", o.po_no)}>
                    {busy ? "Working…" : "Delivery received"}
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
        );
      }}
    </Shell>
  );
}

mount(<PurchaseOrderCard />);
