// OrderForm: the screen for open_order_form. The person picks a customer and products from
// their own company's lists, sees an estimate, reviews, and confirms. The widget then calls
// create_order THROUGH THE HOST (app.callServerTool), the same tool the model uses. The server
// re-checks the company, looks the names up again in that company only, and charges each line
// at the product's current list price, so the widget can't set prices or reach another company.
import { useEffect, useMemo, useState } from "react";
import { mount, niceDate, pkr, Shell, toOutcome, useStockroom } from "../shared/stockroom-app";
import "./form.css";

interface FormOptions {
  customers: { name: string; email: string; city: string }[];
  products: { name: string; category: string; list_price_pkr: number }[];
  more_customers: boolean;
  more_products: boolean;
}
interface CreatedOrder {
  order_no: string;
  order_date: string;
  customer: { name: string; email: string; city: string };
  lines: { product: string; quantity: number; unit_price_pkr: number; line_total_pkr: number }[];
  total_pkr: number;
}
interface Line {
  product: string;
  quantity: number;
}

type Stage = "editing" | "reviewing" | "saving" | "saved";

function OrderForm() {
  const stockroom = useStockroom<FormOptions>("Stockroom order form");
  const { app, input, outcome } = stockroom;
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [stage, setStage] = useState<Stage>("editing");
  const [problem, setProblem] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);

  // The model may pre-fill the form from the conversation ("an order for Hassan Wholesale,
  // 5 bags of rice"). Only names that are really in the lists are kept.
  useEffect(() => {
    const options = outcome?.data;
    if (!options || !input) return;
    const known = (name: unknown, list: { name: string }[]) =>
      list.find((x) => x.name.toLowerCase() === String(name ?? "").trim().toLowerCase())?.name ?? "";
    if (input.customer) setCustomer(known(input.customer, options.customers));
    if (Array.isArray(input.items) && input.items.length > 0) {
      const prefilled = (input.items as { product?: unknown; quantity?: unknown }[])
        .map((i) => ({ product: known(i.product, options.products), quantity: Math.max(1, Math.round(Number(i.quantity) || 1)) }))
        .filter((l) => l.product);
      if (prefilled.length) setLines(prefilled);
    }
  }, [outcome, input]);

  const prices = useMemo(
    () => new Map((outcome?.data?.products ?? []).map((p) => [p.name, p.list_price_pkr])),
    [outcome],
  );
  const filled = lines.filter((l) => l.product);
  const estimate = filled.reduce((sum, l) => sum + (prices.get(l.product) ?? 0) * l.quantity, 0);
  const duplicate = new Set(filled.map((l) => l.product)).size !== filled.length;
  const badQuantity = filled.some((l) => !Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > 10000);
  const ready = !!customer && filled.length > 0 && !duplicate && !badQuantity;

  function setLine(n: number, change: Partial<Line>) {
    setLines(lines.map((l, i) => (i === n ? { ...l, ...change } : l)));
  }

  async function save() {
    if (!app || !ready) return;
    setStage("saving");
    setProblem(null);
    try {
      // Names and quantities only. No prices (the database copies the list price) and no
      // company (the server takes it from the signed-in connection).
      const result = toOutcome<CreatedOrder>(
        await app.callServerTool({ name: "create_order", arguments: { customer, items: filled } }),
      );
      if (result.isError || !result.data) {
        setProblem(result.text || "The order couldn't be saved.");
        setStage("editing");
        return;
      }
      setCreated(result.data);
      setStage("saved");
      // Let the model know, quietly, so it doesn't offer to create the same order again.
      app
        .updateModelContext({ content: [{ type: "text", text: `The user created this order with the order form:\n${result.text}` }] })
        .catch(() => undefined);
    } catch (error) {
      setProblem(`The order couldn't be saved: ${String(error)}. Check the orders list before trying again.`);
      setStage("editing");
    }
  }

  function startOver() {
    setCustomer("");
    setLines([{ product: "", quantity: 1 }]);
    setCreated(null);
    setStage("editing");
  }

  return (
    <Shell title="New sales order" subtitle="Prices are your current list prices, in PKR." stockroom={stockroom}>
      {(options) => {
        if (stage === "saved" && created) {
          return (
            <>
              <p className="notice good" role="status">
                ✓ Order <strong>{created.order_no}</strong> saved for {created.customer.name} on {niceDate(created.order_date)}.
              </p>
              <Receipt lines={created.lines} total={created.total_pkr} />
              <div className="row">
                <button onClick={startOver}>Start another order</button>
              </div>
            </>
          );
        }
        if (stage === "reviewing" || stage === "saving") {
          return (
            <>
              <p>
                Create this order for <strong>{customer}</strong>?
              </p>
              <Receipt
                lines={filled.map((l) => ({
                  product: l.product,
                  quantity: l.quantity,
                  unit_price_pkr: prices.get(l.product) ?? 0,
                  line_total_pkr: (prices.get(l.product) ?? 0) * l.quantity,
                }))}
                total={estimate}
              />
              <p className="sub">The server charges each line at the list price at the moment you confirm.</p>
              <div className="row">
                <button onClick={() => setStage("editing")} disabled={stage === "saving"}>
                  ← Change
                </button>
                <span className="spacer" />
                <button className="primary" onClick={save} disabled={stage === "saving"}>
                  {stage === "saving" ? "Saving…" : "Confirm and create order"}
                </button>
              </div>
            </>
          );
        }
        return (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (ready) setStage("reviewing");
            }}
          >
            <label htmlFor="customer">Customer</label>
            <select id="customer" value={customer} onChange={(e) => setCustomer(e.target.value)} required className="wide">
              <option value="">Choose a customer…</option>
              {options.customers.map((c) => (
                <option key={c.email} value={c.name}>
                  {c.name} ({c.city})
                </option>
              ))}
            </select>
            {options.more_customers ? <p className="sub">Only the first customers are listed. Ask the assistant for anyone else.</p> : null}

            <fieldset>
              <legend>Products</legend>
              {lines.map((line, n) => (
                <div className="line" key={n}>
                  <select
                    aria-label={`Product ${n + 1}`}
                    value={line.product}
                    onChange={(e) => setLine(n, { product: e.target.value })}
                  >
                    <option value="">Choose a product…</option>
                    {options.products.map((p) => (
                      <option key={p.name} value={p.name}>
                        {p.name} ({pkr(p.list_price_pkr)})
                      </option>
                    ))}
                  </select>
                  <input
                    aria-label={`Quantity of product ${n + 1}`}
                    type="number"
                    min={1}
                    max={10000}
                    step={1}
                    value={line.quantity}
                    onChange={(e) => setLine(n, { quantity: Number(e.target.value) })}
                  />
                  <span className="num">{line.product ? pkr((prices.get(line.product) ?? 0) * line.quantity) : ""}</span>
                  <button type="button" aria-label={`Remove product ${n + 1}`} disabled={lines.length === 1} onClick={() => setLines(lines.filter((_, i) => i !== n))}>
                    ✕
                  </button>
                </div>
              ))}
              <button type="button" disabled={lines.length >= 25} onClick={() => setLines([...lines, { product: "", quantity: 1 }])}>
                + Add a product
              </button>
            </fieldset>

            {duplicate ? <p className="notice error">Each product may appear only once: add the quantities together.</p> : null}
            {badQuantity ? <p className="notice error">Quantities are whole numbers from 1 to 10,000.</p> : null}
            {problem ? <p className="notice error" role="alert">{problem}</p> : null}

            <div className="row">
              <span>
                Estimated total: <strong>{pkr(estimate)}</strong>
              </span>
              <span className="spacer" />
              <button type="submit" className="primary" disabled={!ready}>
                Review order
              </button>
            </div>
          </form>
        );
      }}
    </Shell>
  );
}

function Receipt({ lines, total }: { lines: CreatedOrder["lines"]; total: number }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">Product</th>
            <th scope="col" className="num">Qty</th>
            <th scope="col" className="num">Price</th>
            <th scope="col" className="num">Line total</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.product}>
              <td>{l.product}</td>
              <td className="num">{l.quantity.toLocaleString("en-US")}</td>
              <td className="num">{pkr(l.unit_price_pkr)}</td>
              <td className="num">{pkr(l.line_total_pkr)}</td>
            </tr>
          ))}
          <tr>
            <td colSpan={3}>
              <strong>Total</strong>
            </td>
            <td className="num">
              <strong>{pkr(total)}</strong>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

mount(<OrderForm />);
