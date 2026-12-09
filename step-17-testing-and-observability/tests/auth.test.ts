// Tests for sign-in, companies and roles: the locked door, the discovery documents clients
// read, the admin-only tool, and that a change of role or membership takes
// effect on the very next request.
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, connectAs, mcpRequest, type Connected } from "./oauth";

describe("the locked door", () => {
  it("turns away a request with no token, and says where to sign in", async () => {
    const response = await mcpRequest(undefined, "tools/list", {});
    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain("resource_metadata=");
    expect(challenge).toContain("/.well-known/oauth-protected-resource");
  });

  it("turns away a made-up token", async () => {
    const response = await mcpRequest("not-a-real-token", "tools/list", {});
    expect(response.status).toBe(401);
  });

  it("publishes the discovery documents Claude and ChatGPT look for", async () => {
    const resource = await (
      await SELFfetch("/.well-known/oauth-protected-resource/mcp")
    ).json<{ resource: string; authorization_servers: string[] }>();
    expect(resource.resource).toBe("http://localhost/mcp");
    expect(resource.authorization_servers.length).toBe(1);

    // RFC 8414: the issuer's path (/api/auth) goes after the well-known part.
    const issuerPath = new URL(resource.authorization_servers[0]).pathname.replace(/\/$/, "");
    const server = await (
      await SELFfetch(`/.well-known/oauth-authorization-server${issuerPath}`)
    ).json<Record<string, unknown>>();
    expect(server.authorization_endpoint).toBeTruthy();
    expect(server.token_endpoint).toBeTruthy();
    // Both ways for an app to introduce itself are on: the preferred one (CIMD) and the fallback (DCR).
    expect(server.client_id_metadata_document_supported).toBe(true);
    expect(server.registration_endpoint).toBeTruthy();
  });
});

describe("roles: admins and members", () => {
  let hassan: Connected;
  beforeAll(async () => {
    hassan = await connectAs("Mr. Hassan", "hassan@hassan-wholesale.example");
  });

  it("a first sign-up gets a company with that person as its admin", async () => {
    const reply = await callTool(hassan.token, "list_company_members", {});
    expect(reply.result!.isError).toBeFalsy();
    const members = reply.result!.structuredContent?.members as { email: string; role: string }[];
    expect(members).toEqual([expect.objectContaining({ email: "hassan@hassan-wholesale.example", role: "admin" })]);
  });

  it("a demotion to member applies on the very next request", async () => {
    const before = await callTool(hassan.token, "list_company_members", {});
    expect(before.result!.isError).toBeFalsy();

    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(hassan.userId).run();

    // Same token as before: the role is looked up again, not trusted from the token.
    const after = await callTool(hassan.token, "list_company_members", {});
    expect(after.result!.isError).toBe(true);
    expect(after.result!.content![0].text).toContain("Forbidden (403)");

    await env.AUTH_DB.prepare("UPDATE member SET role = 'admin' WHERE userId = ?").bind(hassan.userId).run();
  });

  it("someone removed from the company is refused on the next request", async () => {
    const ali = await connectAs("Ali", "ali@karachi-foods.example");
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(ali.userId).run();
    const response = await mcpRequest(ali.token, "tools/call", { name: "describe_schema", arguments: {} }, "describe_schema");
    expect(response.status).toBe(403);
  });
});

// A plain GET to the Worker, the way a client fetches a discovery document.
function SELFfetch(path: string): Promise<Response> {
  return SELF.fetch(`http://localhost${path}`, { headers: { Host: "localhost" } });
}
