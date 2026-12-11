// The tenant module: WHO is calling, for WHICH company, with WHAT role, and WHERE that company's
// data lives. Resolved ONCE per request, from the verified access token and the database, and
// handed to every tool, resource and prompt. Nothing here ever comes from a tool argument
// (book lessons 18.10 and 18.12).
//
// It also holds the tenant-scoped helpers that every later step reuses:
//   tenantKey()         Workers KV keys          org:<orgId>:settings
//   tenantObjectName()  Durable Object names     org:<orgId>:user:<userId>   (step 11)
//   TenantEnvelope      what every queue message, Workflow run, task and event carries
//                       (steps 12 to 15), re-checked with resolveEnvelope() when it is handled
import { env } from "cloudflare:workers";
import { ORG_CLAIM } from "./auth";
import { readTenantDirectory, SHARED_DATABASE, type DatabaseBinding } from "./db";

export type Role = "admin" | "member";
export type Tier = "shared" | "dedicated";

// The tenant context. Built only by resolveTenant() or resolveEnvelope() below.
export interface TenantContext {
  orgId: string; // the company the token speaks for, chosen when the user connected
  userId: string; // the signed-in person
  role: Role; // their role in that company TODAY, read from the membership table on every request
  tier: Tier; // shared tables, or a dedicated database
  database: DatabaseBinding; // which database the tenant router connects to (from the directory)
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
// Where the company lives: the tenant directory, cached in Workers KV for a minute
// ---------------------------------------------------------------------------

// How long the Worker remembers "where does this company live?". KV's shortest allowed time.
// Moving a company to another tier (npm run tenant:dedicated) shows within this time.
const DIRECTORY_CACHE_SECONDS = 60;

export async function tenantDatabase(orgId: string): Promise<DatabaseBinding> {
  const key = tenantKey({ orgId }, "directory");
  const cached = await env.TENANT_CACHE.get(key);
  if (cached) return cached as DatabaseBinding; // only ever written below, from a checked value
  const database = await readTenantDirectory(orgId);
  // Step 19: a cache write that fails (the free plan's daily KV write limit) must not fail the request.
  try {
    await env.TENANT_CACHE.put(key, database, { expirationTtl: DIRECTORY_CACHE_SECONDS });
  } catch {
    // Not cached this time; the next request asks the tenant directory again.
  }
  return database;
}

function tierOf(database: DatabaseBinding): Tier {
  return database === SHARED_DATABASE ? "shared" : "dedicated";
}

// ---------------------------------------------------------------------------
// Resolving the tenant context
// ---------------------------------------------------------------------------

// From a verified access token: the user and company come from its claims, the role from the
// membership table, the database from the tenant directory. Null means "refuse": the token
// lacks a claim, or the person is no longer a member of that company.
export async function resolveTenant(claims: Record<string, unknown>, requestId: string): Promise<TenantContext | null> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  const clientId = claims.azp ?? claims.client_id;
  if (typeof userId !== "string" || typeof orgId !== "string" || typeof clientId !== "string") return null;
  if (!isSafeId(orgId) || !isSafeId(userId)) return null;

  const role = await currentRole(orgId, userId);
  if (!role) return null;
  const database = await tenantDatabase(orgId);
  return { orgId, userId, role, tier: tierOf(database), database, clientId, requestId };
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

// ---------------------------------------------------------------------------
// The tenant envelope: carried by every piece of background work (steps 12 to 15)
// ---------------------------------------------------------------------------

export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string; // the request that started the work, to follow it through the logs
}

export function envelopeFor(tenant: TenantContext): TenantEnvelope {
  return { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId };
}

// When background work is handled, possibly long after the request: re-check that the person is
// STILL a member, read their role as it is NOW, and look up where the company lives NOW. Null
// means stop: do nothing and record why (AGENTS.md, "Authority at run time").
export async function resolveEnvelope(envelope: TenantEnvelope): Promise<TenantContext | null> {
  if (!isSafeId(envelope.orgId) || !isSafeId(envelope.userId)) return null;
  const role = await currentRole(envelope.orgId, envelope.userId);
  if (!role) return null;
  const database = await tenantDatabase(envelope.orgId);
  return {
    orgId: envelope.orgId,
    userId: envelope.userId,
    role,
    tier: tierOf(database),
    database,
    clientId: "background",
    requestId: envelope.requestId,
  };
}
