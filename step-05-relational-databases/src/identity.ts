// Who is calling: turns a verified access token into the user, company and role that the
// tools can trust. Nothing here ever comes from a tool argument.
import { env } from "cloudflare:workers";
import { ORG_CLAIM } from "./auth";

export type Role = "admin" | "member";

export interface Identity {
  userId: string;
  orgId: string; // the company (tenant) the user chose when they connected
  role: Role; // looked up fresh on every request, never taken from the token
  clientId: string; // which app is calling for them (Claude, ChatGPT...)
}

// Better Auth stores a member's roles as text, comma-separated when there are several.
// "owner" is Better Auth's built-in top role; we treat it like admin.
function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

// Reads the user and company from the token's verified claims, then checks the membership
// table for their *current* role. If an admin removed them from the company since they
// connected, there is no row and the answer is null, so the next request is refused.
export async function resolveIdentity(claims: Record<string, unknown>): Promise<Identity | null> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  const clientId = claims.azp ?? claims.client_id;
  if (typeof userId !== "string" || typeof orgId !== "string" || typeof clientId !== "string") return null;

  const member = await env.AUTH_DB.prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ?")
    .bind(orgId, userId)
    .first<{ role: string }>();
  if (!member) return null;
  return { userId, orgId, role: toRole(member.role), clientId };
}

// Every Workers KV key for a note starts with the company and the owner, so one person's
// list can never include anyone else's notes: org:<orgId>:user:<userId>:note:<noteId>.
export function notePrefix(who: Identity): string {
  return `org:${who.orgId}:user:${who.userId}:note:`;
}
