// A company's people (book lesson 18.14): which companies I belong to, who is in my company,
// inviting someone and removing someone. All of it is in Better Auth's tables in D1.
//
// Why the tools don't call Better Auth's own invite and remove endpoints: those expect a
// browser session (a cookie), and an MCP call carries an access token instead. So we write the
// same tables directly, with the same rules, always for the caller's own company (from the
// token). Accepting an invitation DOES go through Better Auth's own endpoint, on the
// /accept-invite page, because there the invited person is signed in, in their browser.
import { env } from "cloudflare:workers";
import { auth, BASE_URL } from "./auth";
import type { Role, TenantContext } from "./tenant";

// A clear refusal the tool turns into a recoverable error for the model.
export class CompanyActionError extends Error {}

// Better Auth stores dates in D1 as ISO text or as a number; show them as ISO text.
const iso = (value: string | number) => new Date(value).toISOString();

export interface MyCompany {
  name: string;
  role: string;
  joined_at: string;
  current: boolean; // the company this connection speaks for
}

export async function listMyCompanies(tenant: TenantContext): Promise<MyCompany[]> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT o.id AS id, o.name AS name, m.role AS role, m.createdAt AS joinedAt
       FROM member m JOIN organization o ON o.id = m.organizationId
      WHERE m.userId = ?
      ORDER BY m.createdAt
      LIMIT 50`,
  )
    .bind(tenant.userId)
    .all<{ id: string; name: string; role: string; joinedAt: string | number }>();
  // Company IDs stay inside the server: the model never needs them, because no tool takes one.
  return results.map((c) => ({ name: c.name, role: c.role, joined_at: iso(c.joinedAt), current: c.id === tenant.orgId }));
}

export interface Member {
  name: string;
  email: string;
  role: string;
  joined_at: string;
}

export async function listMembers(tenant: TenantContext): Promise<Member[]> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
       FROM member m JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ?
      ORDER BY m.createdAt
      LIMIT 100`,
  )
    .bind(tenant.orgId)
    .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
  return results.map((m) => ({ name: m.name, email: m.email, role: m.role, joined_at: iso(m.joinedAt) }));
}

async function companyName(orgId: string): Promise<string> {
  const row = await env.AUTH_DB.prepare("SELECT name FROM organization WHERE id = ?").bind(orgId).first<{ name: string }>();
  return row?.name ?? "your company";
}

// How long an invitation link works: Better Auth's own default, 48 hours.
const INVITATION_HOURS = 48;

export interface Invitation {
  email: string;
  role: Role;
  company: string;
  expires_at: string;
  accept_link: string;
}

// Records an invitation for the caller's company. The person joins by opening the link while
// signed in with that same email: they need BOTH the secret link and the matching account, so
// knowing someone's email address alone is never enough to join (Better Auth checks both).
export async function inviteMember(tenant: TenantContext, email: string, role: Role): Promise<Invitation> {
  const normalized = email.trim().toLowerCase();
  const existing = await env.AUTH_DB.prepare(
    `SELECT 1 AS found FROM member m JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ? AND lower(u.email) = ?`,
  )
    .bind(tenant.orgId, normalized)
    .first();
  if (existing) throw new CompanyActionError(`${normalized} is already a member of your company.`);

  const context = await auth.$context;
  // A new invitation replaces any older pending one for the same person and company.
  await context.adapter.updateMany({
    model: "invitation",
    where: [
      { field: "organizationId", value: tenant.orgId },
      { field: "email", value: normalized },
      { field: "status", value: "pending" },
    ],
    update: { status: "canceled" },
  });
  const now = new Date();
  const expiresAt = new Date(now.getTime() + INVITATION_HOURS * 60 * 60 * 1000);
  const invitation = await context.adapter.create<Record<string, unknown>, { id: string }>({
    model: "invitation",
    data: {
      organizationId: tenant.orgId,
      email: normalized,
      role,
      status: "pending",
      expiresAt,
      createdAt: now,
      inviterId: tenant.userId,
    },
  });
  return {
    email: normalized,
    role,
    company: await companyName(tenant.orgId),
    expires_at: expiresAt.toISOString(),
    accept_link: `${BASE_URL}/accept-invite?id=${encodeURIComponent(invitation.id)}`,
  };
}

// Removes a person from the caller's company. Their tokens keep their signature until they
// expire, but every request re-checks membership (tenant.ts), so the very next call is refused.
export async function removeMember(tenant: TenantContext, email: string): Promise<Member> {
  const normalized = email.trim().toLowerCase();
  const target = await env.AUTH_DB.prepare(
    `SELECT m.id AS memberId, m.userId AS userId, u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
       FROM member m JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ? AND lower(u.email) = ?`,
  )
    .bind(tenant.orgId, normalized)
    .first<{ memberId: string; userId: string; name: string; email: string; role: string; joinedAt: string | number }>();
  if (!target) throw new CompanyActionError(`Nobody with the email ${normalized} is a member of your company. Nothing was changed.`);
  if (target.userId === tenant.userId) {
    throw new CompanyActionError("You can't remove yourself. Ask another admin of your company to do it. Nothing was changed.");
  }
  // Both statements run together: the membership goes, and any open invitation for them too.
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("DELETE FROM member WHERE id = ? AND organizationId = ?").bind(target.memberId, tenant.orgId),
    env.AUTH_DB.prepare(
      "UPDATE invitation SET status = 'canceled' WHERE organizationId = ? AND lower(email) = ? AND status = 'pending'",
    ).bind(tenant.orgId, normalized),
  ]);
  return { name: target.name, email: target.email, role: target.role, joined_at: iso(target.joinedAt) };
}
