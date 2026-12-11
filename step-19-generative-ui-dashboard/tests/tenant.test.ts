// Tests for the tenant module (src/tenant.ts) and the tenant router's fixed list (src/db.ts):
// the tenant-scoped names every later step reuses, the envelope re-check for background work,
// and the directory failing closed.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEDICATED_DATABASES } from "../src/db";
import { envelopeFor, resolveEnvelope, tenantKey, tenantObjectName, type TenantContext } from "../src/tenant";
import { connectAs, mcpRequest, type Connected } from "./oauth";
import { asOwner, deleteCompany, orgOf } from "./db";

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

describe("tenantObjectName: Durable Object names for step 11", () => {
  it("names one object per person in a company, or one per company", () => {
    expect(tenantObjectName(a)).toBe("org:orgAAA:user:userA1");
    expect(tenantObjectName(a, "company")).toBe("org:orgAAA:company");
    expect(tenantObjectName({ orgId: "orgAAA", userId: "userA2" })).not.toBe(tenantObjectName(a));
  });
});

describe("the tenant router's fixed list of databases", () => {
  it("matches db/tenant-databases.json, so scripts and Worker agree", () => {
    const listed = (JSON.parse(env.TEST_TENANT_DATABASES) as { dedicated: { binding: string }[] }).dedicated.map((d) => d.binding);
    expect(Object.keys(DEDICATED_DATABASES).sort()).toEqual(listed.sort());
  });
});

describe("the tenant envelope for background work", () => {
  let hassan: Connected;
  let orgId: string;
  beforeAll(async () => {
    hassan = await connectAs("Mr. Hassan", "hassan@hassan-wholesale.example");
    orgId = orgOf(hassan.token);
  });

  it("carries the company, the person and the request, and nothing else", () => {
    const ctx: TenantContext = {
      orgId,
      userId: hassan.userId,
      role: "admin",
      tier: "shared",
      database: "HYPERDRIVE",
      clientId: "test",
      requestId: "req-1",
    };
    expect(envelopeFor(ctx)).toEqual({ orgId, userId: hassan.userId, requestId: "req-1" });
  });

  it("is re-checked when handled: the role as it is NOW, and refused once the person has left", async () => {
    const envelope = { orgId, userId: hassan.userId, requestId: "req-2" };
    expect(await resolveEnvelope(envelope)).toMatchObject({ orgId, role: "admin", tier: "shared", clientId: "background" });

    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(hassan.userId).run();
    expect(await resolveEnvelope(envelope)).toMatchObject({ role: "member" });

    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(hassan.userId).run();
    expect(await resolveEnvelope(envelope)).toBeNull();
  });

  it("refuses an envelope whose IDs aren't plain IDs", async () => {
    expect(await resolveEnvelope({ orgId: "x:org:y", userId: hassan.userId, requestId: "r" })).toBeNull();
  });
});

describe("the tenant directory fails closed", () => {
  let sara: Connected;
  let orgId: string;
  beforeAll(async () => {
    sara = await connectAs("Sara", "sara@lahore-traders.example");
    orgId = orgOf(sara.token);
    // A directory row naming a database this Worker doesn't have (allowed by the table's CHECK,
    // but not on the Worker's fixed list).
    await asOwner((db) =>
      db.query(
        "INSERT INTO tenants (org_id, tier, database_binding, database_name) VALUES ($1, 'dedicated', 'HYPERDRIVE_DEDICATED_9', 'stockroom_dedicated_9')",
        [orgId],
      ),
    );
  });
  afterAll(() => deleteCompany(orgId));

  it("refuses the request rather than guess a database", async () => {
    const response = await mcpRequest(sara.token, "tools/call", { name: "list_orders", arguments: {} }, "list_orders");
    expect(response.status).toBe(503);
    // And nothing was cached, so fixing the row takes effect on the next request.
    expect(await env.TENANT_CACHE.get(tenantKey({ orgId }, "directory"))).toBeNull();
  });
});
