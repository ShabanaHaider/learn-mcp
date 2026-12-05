// Tests for step 07's company tools: list_my_companies, company settings (cached in KV),
// invite_member, picking a company when connecting, switching by reconnecting, and
// remove_member, with the role checks on each.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tenantKey } from "../src/tenant";
import { browserPost, callTool, connectAs, connectWithCookie, mcpRequest, signIn, signUp, type Connected, type RpcReply } from "./oauth";
import { asOwner, deleteCompany, orgOf, seedCompany } from "./db";

const content = (reply: RpcReply) => reply.result!.structuredContent as Record<string, unknown>;
const text = (reply: RpcReply) => reply.result!.content![0].text;

let hassan: Connected;
let hassanOrg: string;
beforeAll(async () => {
  hassan = await connectAs("Mr. Hassan", "hassan@hassan-wholesale.example");
  hassanOrg = orgOf(hassan.token);
  await seedCompany(hassanOrg);
});
afterAll(() => deleteCompany(hassanOrg));

describe("list_my_companies", () => {
  it("shows the one company a new account has, as the current one", async () => {
    const reply = await callTool(hassan.token, "list_my_companies", {});
    expect(content(reply).companies).toEqual([expect.objectContaining({ name: "Mr. Hassan's company", role: "admin", current: true })]);
    // Company IDs stay inside the server.
    expect(JSON.stringify(reply)).not.toContain(hassanOrg);
  });
});

describe("company settings", () => {
  it("starts with the defaults, read from the database, then from the KV cache", async () => {
    const first = await callTool(hassan.token, "get_company_settings", {});
    expect(content(first)).toEqual({
      settings: { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 100000, updated_at: null },
      from: "database",
    });
    // The cache entry's name starts with the company.
    expect(await env.TENANT_CACHE.get(tenantKey({ orgId: hassanOrg }, "settings"))).not.toBeNull();
    const second = await callTool(hassan.token, "get_company_settings", {});
    expect(content(second).from).toBe("cache");
  });

  it("an admin's change is saved in the database and clears the cache", async () => {
    const reply = await callTool(hassan.token, "update_company_settings", { currency: "usd", sales_threshold: 250000 });
    expect(reply.result!.isError).toBeFalsy();
    expect(content(reply).settings).toMatchObject({ currency: "USD", fiscal_year_start_month: 7, sales_threshold: 250000 });
    expect(await env.TENANT_CACHE.get(tenantKey({ orgId: hassanOrg }, "settings"))).toBeNull();

    const after = await callTool(hassan.token, "get_company_settings", {});
    expect(content(after)).toMatchObject({ settings: { currency: "USD", sales_threshold: 250000 }, from: "database" });
    const stored = await asOwner(async (db) => (await db.query("SELECT currency, updated_by FROM company_settings WHERE org_id = $1", [hassanOrg])).rows);
    expect(stored).toEqual([{ currency: "USD", updated_by: hassan.userId }]);
  });

  it("refuses bad values, and an empty change, before touching the database", async () => {
    for (const args of [{ currency: "RUPEES" }, { fiscal_year_start_month: 13 }, { sales_threshold: -1 }, {}]) {
      const reply = await callTool(hassan.token, "update_company_settings", args);
      expect(reply.result?.isError ?? reply.error, JSON.stringify(args)).toBeTruthy();
    }
  });

  it("is readable as the resource stockroom://company/settings", async () => {
    const response = await mcpRequest(hassan.token, "resources/read", { uri: "stockroom://company/settings" }, "stockroom://company/settings");
    const reply = (await response.json()) as { result: { contents: { text: string }[]; cacheScope?: string } };
    expect(JSON.parse(reply.result.contents[0].text)).toMatchObject({ currency: "USD" });
    // The answer depends on who asks, so no shared cache may keep it.
    expect(reply.result.cacheScope).toBe("private");
  });
});

describe("a member joins by invitation, picks a company when connecting, and is removed", () => {
  let bilalCookie: string;
  let bilalOwnOrg: string;
  let inHassans: Connected;

  it("only an admin can invite, and the invitation is a link", async () => {
    const reply = await callTool(hassan.token, "invite_member", { email: "Bilal@Hassan-Wholesale.example" });
    expect(reply.result!.isError).toBeFalsy();
    const invitation = content(reply) as { email: string; role: string; accept_link: string };
    expect(invitation).toMatchObject({ email: "bilal@hassan-wholesale.example", role: "member" });
    expect(invitation.accept_link).toMatch(/^http:\/\/localhost\/accept-invite\?id=/);

    // Bilal creates his account (which gives him a company of his own) and opens the link.
    bilalCookie = await signUp("Bilal", "bilal@hassan-wholesale.example");
    const id = new URL(invitation.accept_link).searchParams.get("id")!;

    // Sara knows the link but isn't Bilal: Better Auth refuses her.
    const saraCookie = await signUp("Sara", "sara@lahore-traders.example");
    const stolen = await browserPost(saraCookie, "/api/auth/organization/accept-invitation", { invitationId: id });
    expect(stolen.status).toBe(403);

    const accepted = await browserPost(bilalCookie, "/api/auth/organization/accept-invitation", { invitationId: id });
    expect(accepted.status, await accepted.clone().text()).toBe(200);
  });

  it("someone in two companies picks one when connecting, and the token speaks for that one", async () => {
    // With two companies he must pick: connecting without a choice stops at the company picker
    // (connectWithCookie fails because it never reaches the consent page). No silent default.
    const unpicked = await connectWithCookie(bilalCookie).catch((error: Error) => error.message);
    expect(unpicked).toContain("/select-company");
    const { results } = await env.AUTH_DB.prepare(
      "SELECT m.organizationId AS id FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ? ORDER BY m.createdAt",
    )
      .bind("bilal@hassan-wholesale.example")
      .all<{ id: string }>();
    expect(results.map((r) => r.id)).toContain(hassanOrg);
    bilalOwnOrg = results.find((r) => r.id !== hassanOrg)!.id;

    inHassans = await connectWithCookie(bilalCookie, hassanOrg);
    expect(orgOf(inHassans.token)).toBe(hassanOrg);
    const orders = await callTool(inHassans.token, "list_orders", { page_size: 1 });
    expect(content(orders)).toMatchObject({ matching_orders: 158 });
    const companies = await callTool(inHassans.token, "list_my_companies", {});
    expect(content(companies).companies).toEqual([
      expect.objectContaining({ name: "Bilal's company", role: "admin", current: false }),
      expect.objectContaining({ name: "Mr. Hassan's company", role: "member", current: true }),
    ]);
  });

  it("switching companies means reconnecting: the new token speaks for the other company", async () => {
    const inOwn = await connectWithCookie(bilalCookie, bilalOwnOrg);
    expect(orgOf(inOwn.token)).toBe(bilalOwnOrg);
    const orders = await callTool(inOwn.token, "list_orders", {});
    expect(content(orders)).toMatchObject({ matching_orders: 0 });
    // The older token still speaks for Hassan's company: one token, one company, for life.
    expect(orgOf(inHassans.token)).toBe(hassanOrg);
  });

  it("a member can't change settings, invite or remove people", async () => {
    for (const [tool, args] of [
      ["update_company_settings", { currency: "EUR" }],
      ["invite_member", { email: "someone@example.com" }],
      ["remove_member", { email: "hassan@hassan-wholesale.example" }],
      ["list_company_members", {}],
    ] as const) {
      const reply = await callTool(inHassans.token, tool, args);
      expect(reply.result!.isError, tool).toBe(true);
      expect(text(reply), tool).toContain("Forbidden (403)");
    }
    const settings = await callTool(hassan.token, "get_company_settings", {});
    expect(content(settings)).toMatchObject({ settings: { currency: "USD" } });
  });

  it("an admin can't invite an existing member, or remove themselves or a stranger", async () => {
    const again = await callTool(hassan.token, "invite_member", { email: "bilal@hassan-wholesale.example" });
    expect(text(again)).toContain("already a member");
    const self = await callTool(hassan.token, "remove_member", { email: "hassan@hassan-wholesale.example" });
    expect(text(self)).toContain("can't remove yourself");
    const stranger = await callTool(hassan.token, "remove_member", { email: "sara@lahore-traders.example" });
    expect(text(stranger)).toContain("is a member of your company");
  });

  it("a removed member is refused on the very next request, with the same token", async () => {
    const reply = await callTool(hassan.token, "remove_member", { email: "bilal@hassan-wholesale.example" });
    expect(reply.result!.isError).toBeFalsy();
    expect(content(reply).removed).toMatchObject({ email: "bilal@hassan-wholesale.example", role: "member" });

    const response = await mcpRequest(inHassans.token, "tools/call", { name: "list_orders", arguments: {} }, "list_orders");
    expect(response.status).toBe(403);
    // And signing in again lands him in his own company only: no picker, no way back in.
    const fresh = await connectWithCookie(await signIn("bilal@hassan-wholesale.example"));
    expect(orgOf(fresh.token)).toBe(bilalOwnOrg);
  });
});
