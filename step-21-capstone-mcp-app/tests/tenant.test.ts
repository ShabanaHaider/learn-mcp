// Tests for the tenant module (src/tenant.ts): the tenant-scoped names (KV keys, Durable Object names)
// and the per-request re-check of membership and role, which makes a removal or a demotion take
// effect on the very next call, even while the person's token is still valid.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveTenant, tenantKey, tenantObjectName } from "../src/tenant";
import { ORG_CLAIM } from "../src/auth";
import { connectAs, mcpRequest, callTool, type Connected } from "./oauth";
import { orgOf } from "./db";

const a = { orgId: "orgAAA", userId: "userA1" };
const b = { orgId: "orgBBB", userId: "userB1" };

describe("tenantKey: every KV key starts with the company", () => {
  it("builds org:<orgId>:<parts>", () => {
    expect(tenantKey(a, "settings")).toBe("org:orgAAA:settings");
    expect(tenantKey(a, "user", a.userId, "draft")).toBe("org:orgAAA:user:userA1:draft");
  });

  it("gives two companies different keys for the same thing", () => {
    expect(tenantKey(a, "settings")).not.toBe(tenantKey(b, "settings"));
  });

  it("refuses a part that could pretend to be another company's prefix", () => {
    expect(() => tenantKey(a, "x:org:orgBBB")).toThrow(/Unsafe part/);
    expect(() => tenantKey({ orgId: "orgAAA:org:orgBBB" }, "settings")).toThrow(/Unsafe part/);
    expect(() => tenantKey(a, "")).toThrow(/Unsafe part/);
    expect(() => tenantKey(a)).toThrow(/at least one part/);
  });
});

describe("tenantObjectName: one Durable Object per person in a company", () => {
  it("names one object per person in a company, or one per company", () => {
    expect(tenantObjectName(a)).toBe("org:orgAAA:user:userA1");
    expect(tenantObjectName(a, "company")).toBe("org:orgAAA:company");
    expect(tenantObjectName({ orgId: "orgAAA", userId: "userA2" })).not.toBe(tenantObjectName(a));
    // The same person id in another company is a different object: no shared draft across companies.
    expect(tenantObjectName({ orgId: "orgBBB", userId: "userA1" })).not.toBe(tenantObjectName(a));
  });
});

describe("resolveTenant: the company comes from the token, the role from the database, every time", () => {
  let hassan: Connected;
  let orgId: string;
  beforeAll(async () => {
    hassan = await connectAs("Mr. Hassan", "hassan@hassan-wholesale.example");
    orgId = orgOf(hassan.token);
  });

  const claimsFor = (orgId: string, userId: string) => ({ sub: userId, [ORG_CLAIM]: orgId, azp: "test-client" });

  it("gives the company, person, role and request, and nothing else", async () => {
    expect(await resolveTenant(claimsFor(orgId, hassan.userId), "req-1")).toEqual({
      orgId,
      userId: hassan.userId,
      role: "admin",
      clientId: "test-client",
      requestId: "req-1",
    });
  });

  it("refuses claims whose IDs aren't plain IDs, or that lack the company", async () => {
    expect(await resolveTenant(claimsFor("x:org:y", hassan.userId), "r")).toBeNull();
    expect(await resolveTenant({ sub: hassan.userId, azp: "c" }, "r")).toBeNull();
  });

  it("a demotion takes effect on the next call, and a removal refuses it, with the same token", async () => {
    // Manager first: approving is allowed (the tool exists for managers; no order needed to see the scope check pass).
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(hassan.userId).run();
    expect(await resolveTenant(claimsFor(orgId, hassan.userId), "r")).toMatchObject({ role: "member" });
    const demoted = await callTool(hassan.token, "add_supplier", { name: "Should Not Exist", email: "x@example.com", lead_time_days: 3 });
    expect(demoted.result?.isError).toBe(true);
    expect(demoted.result?.content?.[0]?.text).toMatch(/manager/i);

    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(hassan.userId).run();
    expect(await resolveTenant(claimsFor(orgId, hassan.userId), "r")).toBeNull();
    const removed = await mcpRequest(hassan.token, "tools/call", { name: "list_products", arguments: {} }, "list_products");
    expect(removed.status).toBe(403);
  });
});
