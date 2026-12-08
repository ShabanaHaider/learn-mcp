// Step 16: the AUDIT LOG. One row per tool call: who, which tool, when, what came of it.
//
// The ledger is append-only (migration 0015: the connector role can add and read rows, never
// change or delete them) and sits under the same row-level security as every business table, so
// a company's admins see only their own company's entries.
//
// A row NEVER holds the call's arguments or results (they can contain customers' names, phone
// numbers or secrets). It holds only: who, which tool, outcome, and a short code for the reason.
import { forTenant } from "./db";
import type { TenantContext } from "./tenant";
import { safeError } from "./security";

export type AuditOutcome = "ok" | "error" | "refused" | "confirmation_requested" | "declined";

export interface AuditEntry {
  tool: string;
  outcome: AuditOutcome;
  detail?: string; // a short code like "insufficient_scope"; anything else is cleaned below
}

// Only letters, digits and a few separators survive, and at most 120 characters, so a free-text
// reason can never put a customer's data (or a secret) into the log. The table has the same rule.
export function cleanDetail(detail: string | undefined): string {
  return (detail ?? "").replace(/[^A-Za-z0-9_=:., -]/g, "").slice(0, 120);
}

// Writes one row. A failure to write is logged (with no data) and does NOT break the tool call:
// the person's work matters more than the log line, and the failure itself is visible in the
// Worker's logs as audit_write_failed.
export async function recordAudit(tenant: TenantContext, entry: AuditEntry): Promise<void> {
  try {
    await forTenant(
      tenant,
      (db) =>
        db.query(
          "INSERT INTO audit_log (org_id, user_id, client_id, tool, outcome, detail, request_id) VALUES ($1, $2, $3, $4, $5, $6, $7)",
          [tenant.orgId, tenant.userId, tenant.clientId, entry.tool.slice(0, 100), entry.outcome, cleanDetail(entry.detail), tenant.requestId],
        ),
      { write: true },
    );
  } catch (error) {
    console.error(
      JSON.stringify({ event: "audit_write_failed", orgId: tenant.orgId, requestId: tenant.requestId, error: safeError(error) }),
    );
  }
}

export interface AuditRow {
  id: number;
  at: string;
  user_id: string;
  client_id: string;
  tool: string;
  outcome: string;
  detail: string;
}

// The newest entries first, for the admin-only list_audit_log tool.
export async function listAudit(
  tenant: TenantContext,
  options: { limit: number; outcome?: AuditOutcome; tool?: string },
): Promise<AuditRow[]> {
  return forTenant(tenant, async (db) => {
    const { rows } = await db.query<AuditRow>(
      `SELECT id::int AS id, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at,
              user_id, client_id, tool, outcome, detail
         FROM audit_log
        WHERE org_id = $1 AND ($2::text IS NULL OR outcome = $2) AND ($3::text IS NULL OR tool = $3)
        ORDER BY id DESC
        LIMIT $4`,
      [tenant.orgId, options.outcome ?? null, options.tool ?? null, options.limit],
    );
    return rows;
  });
}
