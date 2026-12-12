// Step 17: the two small pieces of the audit log that have no database in them, in their own file so
// src/telemetry.ts can use them without importing the database code (src/db.ts uses telemetry for
// its spans, and a loop between the two files would never load).
export type AuditOutcome = "ok" | "error" | "refused" | "confirmation_requested" | "declined";

// Only letters, digits and a few separators survive, and at most 120 characters, so a free-text
// reason can never put a customer's data (or a secret) into the log. The table has the same rule.
export function cleanDetail(detail: string | undefined): string {
  return (detail ?? "").replace(/[^A-Za-z0-9_=:., -]/g, "").slice(0, 120);
}
