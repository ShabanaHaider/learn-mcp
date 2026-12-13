// The tenant module: WHO is calling, for WHICH company, with WHAT role. Resolved ONCE per request,
// from the verified access token and the membership table, and handed to every tool. Nothing here
// ever comes from a tool argument (book lessons 18.10 and 18.12).
//
// It also holds the tenant-scoped name helpers:
//   tenantKey()         Workers KV keys          org:<orgId>:settings
//   tenantObjectName()  Durable Object names     org:<orgId>:user:<userId>
//
// Stockroom Inventory runs every company on the SHARED tier (shared tables, row-level security). The
// enterprise tier (a dedicated database per company) was left out on purpose: see NOTES.md.
import { env } from "cloudflare:workers";
import { ORG_CLAIM } from "./auth";

// Better Auth's two roles. In Stockroom Inventory a company ADMIN is a MANAGER (approves and cancels purchase
// orders, manages people and the playbook) and a MEMBER is STAFF (checks stock, records movements, raises orders).
export type Role = "admin" | "member";
export const ROLE_LABEL: Record<Role, string> = { admin: "manager", member: "staff" };

// The tenant context. Built only by resolveTenant() below.
export interface TenantContext {
  orgId: string; // the company the token speaks for, chosen when the user connected
  userId: string; // the signed-in person
  role: Role; // their role in that company TODAY, read from the membership table on every request
  clientId: string; // which app is calling for them (Claude, ChatGPT...), or "background"
  requestId: string; // one ID per request, for logs and for the envelope of any later background work
}

// ---------------------------------------------------------------------------
// Membership and role: checked against the database on EVERY request
// ---------------------------------------------------------------------------

// Better Auth stores a member's roles as text, comma-separated when there are several.
// "owner" is Better Auth's built-in top role; we treat it like admin.
function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

// The person's role in the company right now, or null if they are not a member (any more).
// A token stays valid until it expires, so this check is what makes a removal or a demotion
// take effect on the very next call (book lesson 18.14).
export async function currentRole(orgId: string, userId: string): Promise<Role | null> {
  const member = await env.AUTH_DB.prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ?")
    .bind(orgId, userId)
    .first<{ role: string }>();
  return member ? toRole(member.role) : null;
}

// ---------------------------------------------------------------------------
// Resolving the tenant context
// ---------------------------------------------------------------------------

// From a verified access token: the user and company come from its claims, the role from the
// membership table. Null means "refuse": the token
// lacks a claim, or the person is no longer a member of that company.
export async function resolveTenant(claims: Record<string, unknown>, requestId: string): Promise<TenantContext | null> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  const clientId = claims.azp ?? claims.client_id;
  if (typeof userId !== "string" || typeof orgId !== "string" || typeof clientId !== "string") return null;
  if (!isSafeId(orgId) || !isSafeId(userId)) return null;

  const role = await currentRole(orgId, userId);
  if (!role) return null;
  return { orgId, userId, role, clientId, requestId };
}

// ---------------------------------------------------------------------------
// Tenant-scoped names
// ---------------------------------------------------------------------------

// IDs and key parts may only use letters, digits, "_", "-" and ".". No ":" (the separator), so
// no value can pretend to be another company's prefix, such as "x:org:<another company>".
const SAFE_PART = /^[A-Za-z0-9_.-]{1,128}$/;
function isSafeId(value: string): boolean {
  return SAFE_PART.test(value);
}
function checkPart(part: string): string {
  if (!SAFE_PART.test(part)) throw new Error(`Unsafe part in a tenant-scoped name: ${JSON.stringify(part)}`);
  return part;
}

// A Workers KV key (or cache key, or log field) that starts with the company:
//   tenantKey(tenant, "settings")             -> "org:<orgId>:settings"
//   tenantKey(tenant, "user", userId, "x")    -> "org:<orgId>:user:<userId>:x"
// The ONLY way this server builds a KV key, so two companies can never share an entry.
export function tenantKey(tenant: { orgId: string }, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company");
  return ["org", checkPart(tenant.orgId), ...parts.map(checkPart)].join(":");
}

// The name of a Durable Object (step 11): one per person in a company, or one per company.
// Built from the verified IDs only, never from tool input.
export function tenantObjectName(tenant: { orgId: string; userId: string }, scope: "user" | "company" = "user"): string {
  return scope === "company" ? tenantKey(tenant, "company") : tenantKey(tenant, "user", tenant.userId);
}

