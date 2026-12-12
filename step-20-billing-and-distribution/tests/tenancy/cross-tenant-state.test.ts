// Step 11's part of the cross-tenant suite: the UserState Durable Objects. Every attempt to reach
// another company's (or person's) draft or rate-limit count must FAIL.
//
//   1. object names: built only from the verified company and user, and different per company even
//      for the same user ID; unsafe parts (such as ":") are refused
//   2. drafts: B never sees, changes or clears A's draft, through any draft tool
//   3. tool arguments naming B are ignored: A's calls still reach A's own object
//   4. rate limits: one person using up their allowance never limits another company's person
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tenantObjectName } from "../../src/tenant";
import { WRITE_LIMIT, type UserState } from "../../src/user-state";
import { callTool, connectAs, type Connected, type RpcReply } from "../oauth";
import { deleteCompany, makeDedicated, orgOf, seedCompany } from "../db";

const content = (reply: RpcReply) => reply.result!.structuredContent as Record<string, unknown>;
const text = (reply: RpcReply) => reply.result!.content![0].text;
const objectOf = (orgId: string, userId: string) => env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName({ orgId, userId })));

let a: Connected; // Hassan, admin of A (shared tier)
let b: Connected; // Imran, admin of B (dedicated tier)
let aOrg: string;
let bOrg: string;
beforeAll(async () => {
  a = await connectAs("Mr. Hassan", "hassan-state@hassan-wholesale.example");
  b = await connectAs("Mr. Imran", "imran-state@indus-retail.example");
  aOrg = orgOf(a.token);
  bOrg = orgOf(b.token);
  await makeDedicated(bOrg);
  await seedCompany(aOrg);
  await seedCompany(bOrg, "dedicated");
});
afterAll(async () => {
  await deleteCompany(aOrg);
  await deleteCompany(bOrg); // its directory entry
  await deleteCompany(bOrg, "dedicated");
});

describe("1. object names", () => {
  it("the same user ID in two companies gets two different objects that share nothing", async () => {
    const one = { orgId: "company-one", userId: "same-user" };
    const two = { orgId: "company-two", userId: "same-user" };
    expect(tenantObjectName(one)).toBe("org:company-one:user:same-user");
    expect(tenantObjectName(two)).toBe("org:company-two:user:same-user");
    const idOne = env.USER_STATE.idFromName(tenantObjectName(one));
    const idTwo = env.USER_STATE.idFromName(tenantObjectName(two));
    expect(idOne.equals(idTwo)).toBe(false);

    await objectOf(one.orgId, one.userId).addToDraft({ customer: "Lahore Traders", lines: [{ product: "Basmati Rice 5kg", quantity: 7 }] });
    expect(await objectOf(two.orgId, two.userId).getDraft()).toBeNull();
    expect((await objectOf(one.orgId, one.userId).getDraft())?.lines).toEqual([{ product: "Basmati Rice 5kg", quantity: 7 }]);
  });

  it("refuses unsafe parts, so no ID can pretend to be another company's prefix", () => {
    expect(() => tenantObjectName({ orgId: `x:org:${"b"}`, userId: "u" })).toThrow(/Unsafe part/);
    expect(() => tenantObjectName({ orgId: "a", userId: "u:user:v" })).toThrow(/Unsafe part/);
  });
});

describe("2. drafts", () => {
  it("B never sees, changes or clears A's draft", async () => {
    const added = await callTool(a.token, "add_to_draft", { customer: "Lahore Traders", items: [{ product: "Basmati Rice 5kg", quantity: 9 }] });
    expect(added.result!.isError, text(added)).toBeFalsy();

    const bView = content(await callTool(b.token, "view_draft", {}));
    expect(bView).toMatchObject({ has_draft: false });
    expect(JSON.stringify(bView)).not.toContain("Lahore Traders");

    expect(content(await callTool(b.token, "clear_draft", {}))).toEqual({ cleared: false });
    const bSubmit = await callTool(b.token, "submit_draft", {});
    expect(bSubmit.result!.isError).toBe(true);
    expect(text(bSubmit)).toMatch(/no draft order/);

    // A's draft is untouched, and still only in A's own object.
    const aView = content(await callTool(a.token, "view_draft", {}));
    expect(aView).toMatchObject({ has_draft: true, customer: "Lahore Traders" });
    expect(await objectOf(bOrg, b.userId).getDraft()).toBeNull();
    expect(await objectOf(aOrg, a.userId).getDraft()).not.toBeNull();
    // A's object is A's alone: the same user ID under B's company holds nothing.
    expect(await objectOf(bOrg, a.userId).getDraft()).toBeNull();
  });
});

describe("3. tool arguments that name another company", () => {
  it("org_id, user_id or object names in the arguments are ignored: A's calls reach A's object", async () => {
    await callTool(a.token, "clear_draft", {});
    const sneaky = await callTool(a.token, "add_to_draft", {
      org_id: bOrg,
      orgId: bOrg,
      user_id: b.userId,
      object: tenantObjectName({ orgId: bOrg, userId: b.userId }),
      items: [{ product: "Cooking Oil 5L", quantity: 2 }],
    });
    expect(sneaky.result!.isError, text(sneaky)).toBeFalsy();
    expect(await objectOf(bOrg, b.userId).getDraft()).toBeNull();
    expect((await objectOf(aOrg, a.userId).getDraft())?.lines).toEqual([{ product: "Cooking Oil 5L", quantity: 2 }]);
    await callTool(a.token, "clear_draft", {});
  });
});

describe("4. rate limits", () => {
  it("A using up the whole allowance never limits B", async () => {
    const now = Date.now();
    await runInDurableObject(objectOf(aOrg, a.userId), (_i: UserState, ctx) => {
      ctx.storage.kv.put("writes", Array.from({ length: WRITE_LIMIT }, () => now));
    });
    const aReply = await callTool(a.token, "clear_draft", {});
    expect(text(aReply)).toMatch(/Rate limit reached/);
    const bReply = await callTool(b.token, "clear_draft", {});
    expect(bReply.result!.isError, text(bReply)).toBeFalsy();
  });
});
