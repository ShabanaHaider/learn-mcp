// Each company's own settings (book lesson 19.11): per-company rules without per-company code.
// Stored in Neon (company_settings, under row-level security) and cached in Workers KV under
// org:<orgId>:settings. The cache entry is deleted whenever a manager changes the settings, so the
// next read fetches the new values. Today the one setting is the company's currency.
import type { Client } from "pg";
import { env } from "cloudflare:workers";
import { forTenant } from "./db";
import { tenantKey, type TenantContext } from "./tenant";

export interface CompanySettings {
  currency: string; // three-letter ISO code, such as USD or PKR
  updated_at: string | null; // null while the company still uses the defaults
}

// Used until a manager saves settings. The same value as the column default in migration 0002.
export const DEFAULT_SETTINGS: CompanySettings = { currency: "USD", updated_at: null };

// A safety net: even if a cache delete were ever missed, a stale entry lives at most an hour.
const SETTINGS_CACHE_SECONDS = 3600;

const COLUMNS = `currency, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at`;

export const READ_SETTINGS_SQL = `SELECT ${COLUMNS} FROM company_settings WHERE org_id = $1`;

export const SAVE_SETTINGS_SQL = `
  INSERT INTO company_settings AS s (org_id, currency, updated_by) VALUES ($1, $2, $3)
  ON CONFLICT (org_id) DO UPDATE SET currency = $2, updated_at = now(), updated_by = $3
  RETURNING ${COLUMNS}`;

async function readFromDatabase(db: Client, orgId: string): Promise<CompanySettings> {
  const { rows } = await db.query<CompanySettings>(READ_SETTINGS_SQL, [orgId]);
  return rows[0] ?? DEFAULT_SETTINGS;
}

// The company's settings, and whether they came from the KV cache or the database.
export async function getSettings(tenant: TenantContext): Promise<{ settings: CompanySettings; from: "cache" | "database" }> {
  const key = tenantKey(tenant, "settings");
  const cached = await env.TENANT_CACHE.get<CompanySettings>(key, "json");
  if (cached) return { settings: cached, from: "cache" };
  const settings = await forTenant(tenant, (db) => readFromDatabase(db, tenant.orgId));
  // The cache is only a speed-up. On the free plan KV allows 1,000 writes a day for the whole account; once
  // that is used up, put() throws. A failed cache write must never fail the request.
  try {
    await env.TENANT_CACHE.put(key, JSON.stringify(settings), { expirationTtl: SETTINGS_CACHE_SECONDS });
  } catch {
    // Not cached this time; the next request reads the database again.
  }
  return { settings, from: "database" };
}

// Saves the change (managers only: the tool checks the role first), then clears the cache entry.
export async function updateSettings(tenant: TenantContext, change: { currency: string }): Promise<CompanySettings> {
  const settings = await forTenant(
    tenant,
    async (db) => {
      const { rows } = await db.query<CompanySettings>(SAVE_SETTINGS_SQL, [tenant.orgId, change.currency, tenant.userId]);
      return rows[0];
    },
    { write: true },
  );
  await env.TENANT_CACHE.delete(tenantKey(tenant, "settings"));
  return settings;
}
