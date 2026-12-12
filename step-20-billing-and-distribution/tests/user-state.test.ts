// Step 11's tests for per-user state in the UserState Durable Object:
//   1. the object on its own: the rate limit (with truly simultaneous calls), the rolling window,
//      the submit lock and the clean-up alarm. These talk to objects directly, each test with its
//      own made-up names, so no test uses up another test's calls (book lesson 13.11).
//   2. through /mcp, exactly as Claude or ChatGPT would call it: a draft built over several calls,
//      viewed, submitted once (even when retried), and the rate limit on every write tool.
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { DRAFT_IDLE_MS, WRITE_LIMIT, WRITE_WINDOW_MS, type Draft, type UserState } from "../src/user-state";
import { callMethod, callTool, connectAs, type Connected, type RpcReply } from "./oauth";
import { asOwner, deleteCompany, orgOf, seedCompany } from "./db";

const content = (reply: RpcReply) => reply.result!.structuredContent as Record<string, unknown>;
const text = (reply: RpcReply) => reply.result!.content![0].text;

// A fresh object for one test: a made-up company and user, so its storage starts empty.
function freshObject(label: string) {
  const name = tenantObjectName({ orgId: `test-org-${label}-${crypto.randomUUID()}`, userId: "u1" });
  return env.USER_STATE.get(env.USER_STATE.idFromName(name));
}

describe("the UserState object on its own", () => {
  it("lets exactly 20 of 25 truly simultaneous write calls through, and says when to retry", async () => {
    const state = freshObject("parallel");
    // All 25 are sent at once, without waiting for any answer. The object takes them one by one,
    // so exactly WRITE_LIMIT pass, however they are timed.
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
    const old = Date.now() - WRITE_WINDOW_MS - 1_000;
    await runInDurableObject(state, (_instance: UserState, ctx) => {
      ctx.storage.kv.put("writes", Array.from({ length: WRITE_LIMIT }, (_, i) => old + i));
    });
    const check = await state.takeWriteSlot();
    expect(check).toMatchObject({ allowed: true, used: 1, remaining: WRITE_LIMIT - 1 });
  });

  it("adds quantities for the same product, and locks the draft while it is being submitted", async () => {
    const state = freshObject("lock");
    await state.addToDraft({ customer: null, lines: [{ product: "Basmati Rice 5kg", quantity: 10 }] });
    const added = await state.addToDraft({ customer: "Lahore Traders", lines: [{ product: "basmati rice 5kg", quantity: 5 }] });
    expect(added.ok && added.draft.lines).toEqual([{ product: "Basmati Rice 5kg", quantity: 15 }]);

    const begun = await state.beginSubmit();
    expect(begun.ok).toBe(true);
    const blocked = await state.addToDraft({ customer: null, lines: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    expect(blocked.ok).toBe(false);
    expect((await state.clearDraft()).cleared).toBe(false);

    await state.cancelSubmit(begun.ok ? begun.draft.draftId : "");
    expect((await state.addToDraft({ customer: null, lines: [{ product: "Cooking Oil 5L", quantity: 1 }] })).ok).toBe(true);
  });

  it("refuses to submit an empty draft or one without a customer", async () => {
    const state = freshObject("incomplete");
    expect(await state.beginSubmit()).toMatchObject({ ok: false });
    await state.addToDraft({ customer: null, lines: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    const noCustomer = await state.beginSubmit();
    expect(noCustomer.ok).toBe(false);
    expect(noCustomer.ok ? "" : noCustomer.message).toMatch(/no customer/);
  });

  it("finishSubmit clears only the draft that was submitted", async () => {
    const state = freshObject("finish");
    await state.addToDraft({ customer: "Lahore Traders", lines: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    await state.finishSubmit(crypto.randomUUID()); // some other draft's ID: nothing happens
    expect(await state.getDraft()).not.toBeNull();
    const draft = (await state.getDraft())!;
    await state.finishSubmit(draft.draftId);
    expect(await state.getDraft()).toBeNull();
  });

  it("the alarm clears a draft left unchanged for 24 hours, and then empties the object", async () => {
    const state = freshObject("alarm");
    await state.addToDraft({ customer: null, lines: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    // An alarm is set for 24 hours after the last change.
    const alarmAt = await runInDurableObject(state, (_i: UserState, ctx) => ctx.storage.getAlarm());
    const draft = (await state.getDraft())!;
    expect(alarmAt).toBe(draft.updatedAt + DRAFT_IDLE_MS);

    // Pretend the last change was 25 hours ago, then run the alarm now.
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
    await state.addToDraft({ customer: null, lines: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    expect(await runDurableObjectAlarm(state)).toBe(true);
    expect(await state.getDraft()).not.toBeNull();
  });
});

describe("the draft tools and the rate limit, through /mcp", () => {
  let rep: Connected; // Hassan, admin of a company with Stockroom's sample data
  let orgId: string;
  beforeAll(async () => {
    rep = await connectAs("Mr. Hassan", "hassan-drafts@hassan-wholesale.example");
    orgId = orgOf(rep.token);
    await seedCompany(orgId);
  });
  afterAll(async () => {
    await deleteCompany(orgId);
  });

  async function orderCount(): Promise<number> {
    return asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n);
  }
  const repState = () => env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName({ orgId, userId: rep.userId })));

  it("builds a draft over several calls, shows it with an estimate, and submits it once", async () => {
    const before = await orderCount();
    expect(content(await callTool(rep.token, "view_draft", {}))).toMatchObject({ has_draft: false });

    // Three separate messages, as a rep would send them.
    let reply = await callTool(rep.token, "add_to_draft", { items: [{ product: "basmati rice 5kg", quantity: 10 }] });
    expect(reply.result!.isError).toBeFalsy();
    reply = await callTool(rep.token, "add_to_draft", { items: [{ product: "Cooking Oil 5L", quantity: 4 }, { product: "Basmati Rice 5kg", quantity: 2 }] });
    expect(reply.result!.isError).toBeFalsy();
    reply = await callTool(rep.token, "add_to_draft", { customer: "lahore traders" });
    expect(reply.result!.isError).toBeFalsy();

    const view = content(await callTool(rep.token, "view_draft", {}));
    expect(view).toMatchObject({ has_draft: true, customer: "Lahore Traders" });
    const lines = view.lines as { product: string; quantity: number; line_estimate_pkr: number }[];
    expect(lines.map((l) => [l.product, l.quantity])).toEqual([
      ["Basmati Rice 5kg", 12], // the catalogue's spelling, quantities added together
      ["Cooking Oil 5L", 4],
    ]);
    expect(view.estimated_total_pkr).toBeGreaterThan(0);
    expect(await orderCount()).toBe(before); // nothing saved yet

    const submitted = await callTool(rep.token, "submit_draft", {});
    expect(submitted.result!.isError, text(submitted)).toBeFalsy();
    expect(content(submitted)).toMatchObject({ already_submitted: false, customer: { name: "Lahore Traders" } });
    expect(content(submitted).total_pkr).toBe(view.estimated_total_pkr); // same list prices today
    expect(await orderCount()).toBe(before + 1);
    expect(content(await callTool(rep.token, "view_draft", {}))).toMatchObject({ has_draft: false });
  });

  it("a retried submit never makes a second order (the draft wasn't cleared after the save)", async () => {
    await callTool(rep.token, "add_to_draft", { customer: "Lahore Traders", items: [{ product: "Red Lentils 1kg", quantity: 3 }] });
    const saved = (await repState().getDraft()) as Draft;
    const first = await callTool(rep.token, "submit_draft", {});
    expect(content(first)).toMatchObject({ already_submitted: false });
    const count = await orderCount();

    // Simulate the failure: the order is in Neon, but the draft came back (as if clearing it failed).
    await runInDurableObject(repState(), (_i: UserState, ctx) => {
      ctx.storage.kv.put("draft", { ...saved, submittingSince: null });
    });
    const retry = await callTool(rep.token, "submit_draft", {});
    expect(retry.result!.isError, text(retry)).toBeFalsy();
    expect(content(retry)).toMatchObject({ already_submitted: true, order_no: content(first).order_no });
    expect(await orderCount()).toBe(count); // still one order
    expect(await repState().getDraft()).toBeNull(); // and now the draft is gone
  });

  it("refuses a product that isn't in the catalogue and leaves the draft unchanged", async () => {
    await callTool(rep.token, "add_to_draft", { items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    const reply = await callTool(rep.token, "add_to_draft", { items: [{ product: "Golden Caviar", quantity: 1 }] });
    expect(reply.result!.isError).toBe(true);
    expect(text(reply)).toMatch(/No product called "Golden Caviar"/);
    expect(text(reply)).toMatch(/Basmati Rice 5kg/); // lists valid names so the model can fix it
    const view = content(await callTool(rep.token, "view_draft", {}));
    expect((view.lines as unknown[]).length).toBe(1);

    // Submitting without a customer is refused and saves nothing.
    const before = await orderCount();
    const submit = await callTool(rep.token, "submit_draft", {});
    expect(submit.result!.isError).toBe(true);
    expect(text(submit)).toMatch(/no customer/);
    expect(await orderCount()).toBe(before);

    const cleared = await callTool(rep.token, "clear_draft", {});
    expect(content(cleared)).toEqual({ cleared: true });
    expect(content(await callTool(rep.token, "clear_draft", {}))).toEqual({ cleared: false });
  });

  it("sets the right annotations on the draft tools", async () => {
    const tools = (await callMethod(rep.token, "tools/list", {})).result!.tools as { name: string; annotations?: Record<string, boolean> }[];
    const byName = new Map(tools.map((t) => [t.name, t.annotations ?? {}]));
    expect(byName.get("view_draft")).toMatchObject({ readOnlyHint: true });
    expect(byName.get("add_to_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(byName.get("clear_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(byName.get("submit_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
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
  afterAll(async () => {
    await deleteCompany(orgId);
  });

  // Valid arguments for every write tool. Nothing should run: each call must be refused by the
  // rate limit first. If a new write tool is added without a row here, the next test fails.
  const WRITE_CALLS: Record<string, Record<string, unknown>> = {
    create_order: { customer: "Lahore Traders", items: [{ product: "Basmati Rice 5kg", quantity: 1 }] },
    add_to_draft: { customer: "Lahore Traders" },
    clear_draft: {},
    submit_draft: {},
    update_company_settings: { fiscal_year_start_month: 3 },
    update_company_playbook: { monthly_revenue_target: 1000 },
    invite_member: { email: "someone@rate-limit.example" },
    remove_member: { email: "someone@rate-limit.example" },
    add_policy_document: { document_id: "limits", title: "Limits policy", text: "1. A rule." },
    bulk_import_orders: { csv: "order_date,customer,product,quantity\n2026-01-05,Lahore Traders,Basmati Rice 5kg,1" },
    start_sales_report: { year: 2025 },
    approve_report: { report_id: "00000000-0000-4000-8000-000000000000" },
    // Step 14
    generate_sales_report: { year: 2025 },
    cancel_sales_report: { report_id: "00000000-0000-4000-8000-000000000000" },
    // Step 20
    upgrade_plan: { plan: "pro" },
  };

  it("every write tool (readOnlyHint false) is in the list above", async () => {
    const tools = (await callMethod(busy.token, "tools/list", {})).result!.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[];
    const writers = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name).sort();
    expect(writers).toEqual(Object.keys(WRITE_CALLS).sort());
  });

  it("25 simultaneous write calls: exactly 20 run, 5 get a clear error that says when to retry", async () => {
    const replies = await Promise.all(Array.from({ length: 25 }, () => callTool(busy.token, "clear_draft", {})));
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
    const draft = await callTool(busy.token, "view_draft", {});
    expect(draft.result!.isError).toBeFalsy();
    // Nothing ran: the settings and the playbook are still the defaults.
    expect((content(settings).settings as { fiscal_year_start_month: number }).fiscal_year_start_month).toBe(7); // the default, not the 3 asked for above
  });
});
