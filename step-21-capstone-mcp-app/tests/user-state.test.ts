// Tests for EXTRA 2, per-user state in the UserState Durable Object:
//   1. the object on its own: the rate limit (with truly simultaneous calls), the rolling window,
//      the submit lock and the clean-up alarm. These talk to objects directly, each test with its
//      own made-up names, so no test uses up another test's calls.
//   2. through /mcp, exactly as Claude or ChatGPT would call it: a purchase-order draft built over
//      several messages, viewed, submitted once (even when retried), and the rate limit on every write tool.
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { DRAFT_IDLE_MS, WINDOW_MS, WRITE_LIMIT, type PoDraft, type UserState } from "../src/user-state";
import { callMethod, callTool, connectAs, type Connected, type RpcReply } from "./oauth";
import { asOwner, deleteCompany, orgOf, seedCompany } from "./db";

const content = (reply: RpcReply) => reply.result!.structuredContent as Record<string, unknown>;
const text = (reply: RpcReply) => reply.result!.content![0].text;

// A fresh object for one test: a made-up company and user, so its storage starts empty.
function freshObject(label: string) {
  const name = tenantObjectName({ orgId: `test-org-${label}-${crypto.randomUUID()}`, userId: "u1" });
  return env.USER_STATE.get(env.USER_STATE.idFromName(name));
}
const add = (lines: { product: string; quantity: number }[], supplier: string | null = null) => ({ supplier, notes: null, lines });

describe("the UserState object on its own", () => {
  it("lets exactly 20 of 25 truly simultaneous write calls through, and says when to retry", async () => {
    const state = freshObject("parallel");
    const results = await Promise.all(Array.from({ length: 25 }, () => state.takeWriteSlot()));
    expect(results.filter((r) => r.allowed)).toHaveLength(WRITE_LIMIT);
    const refused = results.filter((r) => !r.allowed);
    expect(refused).toHaveLength(5);
    for (const r of refused) {
      if (r.allowed) continue;
      expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(r.retryAfterSeconds).toBeLessThanOrEqual(60);
      expect(r.used).toBe(WRITE_LIMIT);
    }
  });

  it("is a rolling minute: calls older than 60 seconds no longer count", async () => {
    const state = freshObject("window");
    const old = Date.now() - WINDOW_MS - 1_000;
    await runInDurableObject(state, (_instance: UserState, ctx) => {
      ctx.storage.kv.put("writes", Array.from({ length: WRITE_LIMIT }, (_, i) => old + i));
    });
    expect(await state.takeWriteSlot()).toMatchObject({ allowed: true, used: 1, remaining: WRITE_LIMIT - 1 });
  });

  it("adds quantities for the same product, and locks the draft while it is being submitted", async () => {
    const state = freshObject("lock");
    await state.addToDraft(add([{ product: "Basmati Rice 5kg", quantity: 100 }]));
    const added = await state.addToDraft(add([{ product: "basmati rice 5kg", quantity: 50 }], "Punjab Grain Traders"));
    expect(added.ok && added.draft.lines).toEqual([{ product: "Basmati Rice 5kg", quantity: 150 }]);

    const begun = await state.beginSubmit();
    expect(begun.ok).toBe(true);
    expect((await state.addToDraft(add([{ product: "Sugar 5kg", quantity: 1 }]))).ok).toBe(false);
    expect((await state.clearDraft()).cleared).toBe(false);

    await state.cancelSubmit(begun.ok ? begun.draft.draftId : "");
    expect((await state.addToDraft(add([{ product: "Sugar 5kg", quantity: 1 }]))).ok).toBe(true);
  });

  it("refuses to submit an empty draft or one without a supplier", async () => {
    const state = freshObject("incomplete");
    expect(await state.beginSubmit()).toMatchObject({ ok: false });
    await state.addToDraft(add([{ product: "Basmati Rice 5kg", quantity: 1 }]));
    const noSupplier = await state.beginSubmit();
    expect(noSupplier.ok ? "" : noSupplier.message).toMatch(/no supplier/);
  });

  it("refuses a line over 100,000 units, and more than 25 products", async () => {
    const state = freshObject("limits");
    expect((await state.addToDraft(add([{ product: "Sugar 5kg", quantity: 100_001 }]))).ok).toBe(false);
    const many = Array.from({ length: 26 }, (_, i) => ({ product: `Product ${i}`, quantity: 1 }));
    expect((await state.addToDraft(add(many))).ok).toBe(false);
    expect(await state.getDraft()).toBeNull(); // nothing was kept from either refusal
  });

  it("finishSubmit clears only the draft that was submitted", async () => {
    const state = freshObject("finish");
    await state.addToDraft(add([{ product: "Basmati Rice 5kg", quantity: 1 }], "Punjab Grain Traders"));
    await state.finishSubmit(crypto.randomUUID()); // some other draft's ID: nothing happens
    const draft = (await state.getDraft())!;
    expect(draft).not.toBeNull();
    await state.finishSubmit(draft.draftId);
    expect(await state.getDraft()).toBeNull();
  });

  it("the alarm clears a draft left unchanged for 7 days, and then empties the object", async () => {
    const state = freshObject("alarm");
    await state.addToDraft(add([{ product: "Basmati Rice 5kg", quantity: 1 }]));
    const alarmAt = await runInDurableObject(state, (_i: UserState, ctx) => ctx.storage.getAlarm());
    const draft = (await state.getDraft())!;
    expect(alarmAt).toBe(draft.updatedAt + DRAFT_IDLE_MS);

    await runInDurableObject(state, (_i: UserState, ctx) => {
      ctx.storage.kv.put("draft", { ...draft, updatedAt: Date.now() - DRAFT_IDLE_MS - 60 * 60 * 1000 });
      ctx.storage.kv.delete("writes");
    });
    expect(await runDurableObjectAlarm(state)).toBe(true);
    expect(await state.getDraft()).toBeNull();
    const left = await runInDurableObject(state, (_i: UserState, ctx) => [...ctx.storage.kv.list()].length);
    expect(left).toBe(0);
  });

  it("the alarm keeps a draft that is still fresh", async () => {
    const state = freshObject("fresh");
    await state.addToDraft(add([{ product: "Basmati Rice 5kg", quantity: 1 }]));
    expect(await runDurableObjectAlarm(state)).toBe(true);
    expect(await state.getDraft()).not.toBeNull();
  });
});

describe("the purchase-order draft tools, through /mcp", () => {
  let buyer: Connected; // Hassan, manager of a company with the sample data
  let orgId: string;
  beforeAll(async () => {
    buyer = await connectAs("Mr. Hassan", "hassan-drafts@hassan-wholesale.example");
    orgId = orgOf(buyer.token);
    await seedCompany(orgId);
  });
  afterAll(() => deleteCompany(orgId));

  const orderCount = () => asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM purchase_orders WHERE org_id = $1", [orgId])).rows[0].n as number);
  const buyerState = () => env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName({ orgId, userId: buyer.userId })));

  it("builds a draft over several messages, shows it with an estimate, and submits it once", async () => {
    const before = await orderCount();
    expect(content(await callTool(buyer.token, "view_po_draft", {}))).toMatchObject({ has_draft: false });

    // Three separate messages, as a buyer would send them.
    let reply = await callTool(buyer.token, "add_to_po_draft", { items: [{ product: "basmati rice 5kg", quantity: 100 }] });
    expect(reply.result!.isError, text(reply)).toBeFalsy();
    reply = await callTool(buyer.token, "add_to_po_draft", { items: [{ product: "SUGAR-5", quantity: 50 }, { product: "RICE-5", quantity: 20 }] });
    expect(reply.result!.isError, text(reply)).toBeFalsy();
    reply = await callTool(buyer.token, "add_to_po_draft", { supplier: "punjab grain traders", notes: "Deliver on Monday" });
    expect(reply.result!.isError, text(reply)).toBeFalsy();

    const view = content(await callTool(buyer.token, "view_po_draft", {}));
    expect(view).toMatchObject({ has_draft: true, supplier: "Punjab Grain Traders", notes: "Deliver on Monday", currency: "USD" });
    const lines = view.lines as { product: string; quantity: number }[];
    expect(lines.map((l) => [l.product, l.quantity])).toEqual([
      ["Basmati Rice 5kg", 120], // the catalogue's spelling, quantities added together (by name or SKU)
      ["Sugar 5kg", 50],
    ]);
    expect(view.estimated_total).toBe(120 * 9.5 + 50 * 4.3);
    expect(await orderCount()).toBe(before); // nothing saved yet

    const submitted = await callTool(buyer.token, "submit_po_draft", {});
    expect(submitted.result!.isError, text(submitted)).toBeFalsy();
    expect(content(submitted)).toMatchObject({ already_submitted: false, order: { status: "submitted", supplier: { name: "Punjab Grain Traders" } } });
    expect((content(submitted).order as { total: number }).total).toBe(view.estimated_total); // same costs today
    expect(await orderCount()).toBe(before + 1);
    expect(content(await callTool(buyer.token, "view_po_draft", {}))).toMatchObject({ has_draft: false });
  });

  it("a retried submit never makes a second order (the draft wasn't cleared after the save)", async () => {
    await callTool(buyer.token, "add_to_po_draft", { supplier: "Indus Tea House", items: [{ product: "TEA-500", quantity: 30 }] });
    const saved = (await buyerState().getDraft()) as PoDraft;
    const first = await callTool(buyer.token, "submit_po_draft", {});
    expect(content(first)).toMatchObject({ already_submitted: false });
    const count = await orderCount();

    // Simulate the failure: the order is in Neon, but the draft came back (as if clearing it failed).
    await runInDurableObject(buyerState(), (_i: UserState, ctx) => {
      ctx.storage.kv.put("draft", { ...saved, submittingSince: null });
    });
    const retry = await callTool(buyer.token, "submit_po_draft", {});
    expect(retry.result!.isError, text(retry)).toBeFalsy();
    expect(content(retry)).toMatchObject({ already_submitted: true, order: { po_no: (content(first).order as { po_no: string }).po_no } });
    expect(await orderCount()).toBe(count); // still one order
    expect(await buyerState().getDraft()).toBeNull(); // and now the draft is gone
  });

  it("refuses a product that isn't in the catalogue, or isn't sold by the draft's supplier, and leaves the draft unchanged", async () => {
    await callTool(buyer.token, "add_to_po_draft", { items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    const unknown = await callTool(buyer.token, "add_to_po_draft", { items: [{ product: "Golden Caviar", quantity: 1 }] });
    expect(unknown.result!.isError).toBe(true);
    expect(text(unknown)).toMatch(/Not in your company's catalogue: "golden caviar"/);
    expect(text(unknown)).toMatch(/Basmati Rice 5kg/); // lists valid names so the model can fix it
    expect((content(await callTool(buyer.token, "view_po_draft", {})).lines as unknown[]).length).toBe(1);

    // Submitting without a supplier is refused and saves nothing.
    const before = await orderCount();
    const submit = await callTool(buyer.token, "submit_po_draft", {});
    expect(submit.result!.isError).toBe(true);
    expect(text(submit)).toMatch(/no supplier/);
    expect(await orderCount()).toBe(before);

    // Cooking oil comes from Karachi Oil Mills, not from the rice supplier.
    await callTool(buyer.token, "add_to_po_draft", { supplier: "Punjab Grain Traders" });
    const wrongSupplier = await callTool(buyer.token, "add_to_po_draft", { items: [{ product: "OIL-5", quantity: 1 }] });
    expect(wrongSupplier.result!.isError).toBe(true);
    expect((content(await callTool(buyer.token, "view_po_draft", {})).lines as unknown[]).length).toBe(1);

    expect(content(await callTool(buyer.token, "clear_po_draft", {}))).toEqual({ cleared: true });
    expect(content(await callTool(buyer.token, "clear_po_draft", {}))).toEqual({ cleared: false });
  });

  it("sets the right annotations on the draft tools", async () => {
    const tools = (await callMethod(buyer.token, "tools/list", {})).result!.tools as { name: string; annotations?: Record<string, boolean> }[];
    const byName = new Map(tools.map((t) => [t.name, t.annotations ?? {}]));
    expect(byName.get("view_po_draft")).toMatchObject({ readOnlyHint: true });
    expect(byName.get("add_to_po_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(byName.get("clear_po_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(byName.get("submit_po_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
  });
});

describe("the rate limit on every write tool, through /mcp", () => {
  // A separate person (and company), so these calls never use up the draft tests' allowance.
  let busy: Connected;
  let orgId: string;
  beforeAll(async () => {
    busy = await connectAs("Busy Script", "busy-script@rate-limit.example");
    orgId = orgOf(busy.token);
  });
  afterAll(() => deleteCompany(orgId));

  // Valid arguments for every write tool. Nothing should run: each call must be refused by the
  // rate limit first. If a new write tool is added without a row here, the next test fails.
  const WRITE_CALLS: Record<string, Record<string, unknown>> = {
    record_stock_movement: { product: "RICE-5", kind: "sale", quantity: 1 },
    create_purchase_order: { supplier: "Punjab Grain Traders", items: [{ product: "RICE-5", quantity: 1 }] },
    place_purchase_order: { po_no: "PO-1003" },
    record_po_payment: { po_no: "PO-1003" },
    receive_purchase_order: { po_no: "PO-1002" },
    approve_purchase_order: { po_no: "PO-1003" },
    cancel_purchase_order: { po_no: "PO-1003" },
    add_to_po_draft: { supplier: "Punjab Grain Traders" },
    clear_po_draft: {},
    submit_po_draft: {},
    add_supplier: { name: "Rate Limit Supplier", email: "rl@supplier.example" },
    add_product: { sku: "RL-1", name: "Rate limit product", unit_cost: 1, reorder_point: 1, reorder_qty: 1, supplier: "Rate Limit Supplier" },
    update_company_settings: { currency: "PKR" },
    update_company_playbook: { approval_limit: 1000 },
    invite_member: { email: "someone@rate-limit.example" },
    remove_member: { email: "someone@rate-limit.example" },
  };

  it("every write tool (readOnlyHint false) is in the list above", async () => {
    const tools = (await callMethod(busy.token, "tools/list", {})).result!.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[];
    const writers = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name).sort();
    expect(writers).toEqual(Object.keys(WRITE_CALLS).sort());
  });

  it("25 simultaneous write calls: exactly 20 run, 5 get a clear error that says when to retry", async () => {
    const replies = await Promise.all(Array.from({ length: 25 }, () => callTool(busy.token, "clear_po_draft", {})));
    const limited = replies.filter((r) => r.result!.isError && /Rate limit reached/.test(text(r)));
    expect(limited).toHaveLength(5);
    expect(replies.filter((r) => !r.result!.isError)).toHaveLength(WRITE_LIMIT);
    expect(text(limited[0])).toMatch(/limit is 20 per person per minute/);
    expect(text(limited[0])).toMatch(/Try again in \d+ second\(s\), at \d\d:\d\d:\d\d UTC/);
    expect(text(limited[0])).toMatch(/don't retry in a loop/);
  });

  it("while limited, every write tool is refused before it does anything, and reading still works", async () => {
    for (const [tool, args] of Object.entries(WRITE_CALLS)) {
      const reply = await callTool(busy.token, tool, args);
      expect(reply.result!.isError, tool).toBe(true);
      expect(text(reply), tool).toMatch(/Rate limit reached/);
    }
    const settings = await callTool(busy.token, "get_company_settings", {});
    expect(settings.result!.isError).toBeFalsy();
    expect((await callTool(busy.token, "view_po_draft", {})).result!.isError).toBeFalsy();
    // Nothing ran: the currency is still the default, not the PKR asked for above.
    expect((content(settings).settings as { currency: string }).currency).toBe("USD");
  });
});
