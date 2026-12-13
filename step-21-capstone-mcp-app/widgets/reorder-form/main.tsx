// ReorderForm: the screen for open_reorder_form. The person picks a supplier, sees that supplier's products with
// stock on hand, on order and a suggested quantity, adjusts the quantities, adds a note, reviews and confirms.
// The widget then calls create_purchase_order THROUGH THE HOST (app.callServerTool), the same tool the model
// uses. The server re-checks the company, looks every name up again in that company only, and costs each line
// itself, so the form can't set prices or reach another company.
import { useEffect, useMemo, useState } from "react";
import { money, mount, Shell, toOutcome, useStockroom } from "../shared/stockroom-app";
import "../shared/inventory.css";

interface Options {
  suppliers: { name: string; lead_time_days: number }[];
  products: { name: string; sku: string; supplier: string; unit: string; unit_cost: number | null; on_hand: number; on_order: number; reorder_point: number; suggested_qty: number }[];
  currency: string;
  approval_limit: number | null;
}
interface Created {
  order: { po_no: string; status: string; total: number | null; expected_by: string | null; approved_automatically: boolean };
}
type Stage = "editing" | "reviewing" | "saving" | "saved";

function ReorderForm() {
  const stockroom = useStockroom<Options>("Stockroom reorder form");
  const { app, input, outcome } = stockroom;
  const [supplier, setSupplier] = useState("");
  const [qty, setQty] = useState<Record<string, number>>({});
  const [notes, setNotes] = useState("");
  const [stage, setStage] = useState<Stage>("editing");
  const [problem, setProblem] = useState<string | null>(null);
  const [created, setCreated] = useState<Created["order"] | null>(null);

  const options = outcome?.data;

  // Start with the supplier the model named (or the first one with something to reorder), and suggested
  // quantities; then apply any quantities the model pre-filled from the conversation.
  useEffect(() => {
    if (!options) return;
    const byName = (n: unknown) => options.suppliers.find((s) => s.name.toLowerCase() === String(n ?? "").trim().toLowerCase())?.name;
    const firstSuggested = options.products.find((p) => p.suggested_qty > 0)?.supplier;
    const chosen = byName(input?.supplier) ?? firstSuggested ?? options.suppliers[0]?.name ?? "";
    const start: Record<string, number> = {};
    for (const p of options.products) if (p.suggested_qty > 0) start[p.name] = p.suggested_qty;
    if (Array.isArray(input?.items)) {
      for (const item of input.items as { product?: unknown; quantity?: unknown }[]) {
        const key = String(item.product ?? "").trim().toLowerCase();
        const p = options.products.find((x) => x.name.toLowerCase() === key || x.sku.toLowerCase() === key);
        if (p) start[p.name] = Math.max(0, Math.round(Number(item.quantity) || 0));
      }
    }
    setSupplier(chosen);
    setQty(start);
  }, [options, input]);

  const lines = useMemo(() => (options?.products ?? []).filter((p) => p.supplier === supplier), [options, supplier]);
  const chosenLines = lines.filter((p) => (qty[p.name] ?? 0) > 0);
  // The server sends null costs to staff: the form then shows quantities only, and the server still checks the
  // approval limit against the real total when the order is created.
  const costs = (options?.products ?? []).every((p) => p.unit_cost !== null);
  const total = chosenLines.reduce((sum, p) => sum + (p.unit_cost ?? 0) * (qty[p.name] ?? 0), 0);
  const badQty = chosenLines.some((p) => !Number.isInteger(qty[p.name]) || qty[p.name] > 100000);
  const ready = !!supplier && chosenLines.length > 0 && !badQty;

  async function save() {
    if (!app || !ready) return;
    setStage("saving");
    setProblem(null);
    try {
      // Names and quantities only. No prices (the server costs each line) and no company (the server takes it
      // from the signed-in connection).
      const items = chosenLines.map((p) => ({ product: p.name, quantity: qty[p.name] }));
      const result = toOutcome<Created>(await app.callServerTool({ name: "create_purchase_order", arguments: { supplier, items, notes } }));
      if (result.isError || !result.data) {
        setProblem(result.text || "The purchase order couldn't be created.");
        setStage("editing");
        return;
      }
      setCreated(result.data.order);
      setStage("saved");
      app.updateModelContext({ content: [{ type: "text", text: `The user created this purchase order with the reorder form:\n${result.text}` }] }).catch(() => undefined);
    } catch (error) {
      setProblem(`The purchase order couldn't be created: ${String(error)}. Check the open orders before trying again.`);
      setStage("editing");
    }
  }

  return (
    <Shell title="Reorder stock" subtitle="Suggested quantities are filled in for items at or below their reorder point." stockroom={stockroom}>
      {(o) => {
        if (stage === "saved" && created) {
          return (
            <>
              <p className="notice good" role="status">
                ✓ Purchase order <strong>{created.po_no}</strong> created for {supplier}{created.total !== null ? `: ${money(created.total, o.currency)}` : ""}.{" "}
                {created.status === "approved"
                  ? `Approved automatically (under the approval limit)${created.expected_by ? `, expected by ${created.expected_by}` : ""}.`
                  : "It is waiting for a manager's approval."}
              </p>
              <div className="row">
                <button onClick={() => { setCreated(null); setStage("editing"); }}>Start another order</button>
              </div>
            </>
          );
        }
        if (stage === "reviewing" || stage === "saving") {
          const needsApproval = costs ? o.approval_limit === null || total > o.approval_limit : null;
          return (
            <>
              <p>
                Send this purchase order to <strong>{supplier}</strong>?
              </p>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Product</th>
                      <th scope="col" className="num">Qty</th>
                      {costs ? <th scope="col" className="num">Line total</th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {chosenLines.map((p) => (
                      <tr key={p.sku}>
                        <td>{p.name}</td>
                        <td className="num">{qty[p.name].toLocaleString("en-US")} {p.unit}</td>
                        {costs ? <td className="num">{money((p.unit_cost ?? 0) * qty[p.name], o.currency)}</td> : null}
                      </tr>
                    ))}
                    {costs ? (
                      <tr>
                        <td colSpan={2}><strong>Estimated total</strong></td>
                        <td className="num"><strong>{money(total, o.currency)}</strong></td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
              <p className="sub">
                {needsApproval === null
                  ? "If the order is within the approval limit it is approved at once; otherwise it waits for a manager. Costs are shown to managers only."
                  : needsApproval
                    ? "This order will wait for a manager's approval."
                    : "This order is within the approval limit, so it is approved at once."}{" "}
                The server costs each line at today's unit cost.
              </p>
              <div className="row">
                <button onClick={() => setStage("editing")} disabled={stage === "saving"}>← Change</button>
                <span className="spacer" />
                <button className="primary" onClick={save} disabled={stage === "saving"}>
                  {stage === "saving" ? "Creating…" : "Confirm purchase order"}
                </button>
              </div>
            </>
          );
        }
        return (
          <form onSubmit={(e) => { e.preventDefault(); if (ready) setStage("reviewing"); }}>
            <label htmlFor="supplier">Supplier</label>
            <select id="supplier" className="wide" value={supplier} onChange={(e) => setSupplier(e.target.value)}>
              {o.suppliers.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name} (delivers in {s.lead_time_days} day(s))
                </option>
              ))}
            </select>
            <div style={{ marginTop: 10 }}>
              {lines.length === 0 ? <p className="notice">This supplier has no products yet.</p> : null}
              {lines.map((p, i) => (
                <div className="line" key={p.sku}>
                  <div>
                    {p.name}
                    <div className="meta">
                      {p.on_hand} on hand · {p.on_order} on order · reorder at {p.reorder_point}{costs ? ` · ${money(p.unit_cost, o.currency)} per ${p.unit}` : ""}
                    </div>
                  </div>
                  <input
                    aria-label={`Quantity of ${p.name}`}
                    type="number"
                    min={0}
                    max={100000}
                    step={1}
                    value={qty[p.name] ?? 0}
                    onChange={(e) => setQty({ ...qty, [p.name]: Math.max(0, Math.round(Number(e.target.value) || 0)) })}
                    autoFocus={i === 0}
                  />
                  <span className="num">{costs && (qty[p.name] ?? 0) > 0 ? money((p.unit_cost ?? 0) * qty[p.name], o.currency) : ""}</span>
                </div>
              ))}
            </div>
            <label htmlFor="notes" style={{ marginTop: 10 }}>Note for the supplier or manager (optional)</label>
            <input id="notes" className="wide" maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value.replace(/[\r\n]+/g, " "))} />
            {badQty ? <p className="notice error">Quantities are whole numbers up to 100,000.</p> : null}
            {problem ? <p className="notice error" role="alert">{problem}</p> : null}
            <div className="row">
              {costs ? <span>Estimated total: <strong>{money(total, o.currency)}</strong></span> : <span className="sub">{chosenLines.length} product(s) chosen</span>}
              <span className="spacer" />
              <button type="submit" className="primary" disabled={!ready}>Review order</button>
            </div>
          </form>
        );
      }}
    </Shell>
  );
}

mount(<ReorderForm />);
