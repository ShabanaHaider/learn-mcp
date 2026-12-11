// Each company's own settings (book lesson 19.11): per-company rules without per-company code.
// Stored in the company's own database (shared or dedicated, through forTenant, with row-level
// security) and cached in Workers KV under org:<orgId>:settings. The cache entry is deleted
// whenever an admin changes the settings, so the next read fetches the new values.
import type { Client } from "pg";
import { env } from "cloudflare:workers";
import { forTenant } from "./db";
import { tenantKey, type TenantContext } from "./tenant";

export interface CompanySettings {
  currency: string; // three-letter ISO code, such as PKR
  fiscal_year_start_month: number; // 1 = January ... 7 = July
  sales_threshold: number; // orders at or above this total count as "large"
  updated_at: string | null; // null while the company still uses the defaults
}

// Used until an admin saves settings. The same values as the column defaults in migration 0006.
export const DEFAULT_SETTINGS: CompanySettings = {
  currency: "PKR",
  fiscal_year_start_month: 7,
  sales_threshold: 100000,
  updated_at: null,
};

// A safety net: even if a cache delete were ever missed, a stale entry lives at most an hour.
const SETTINGS_CACHE_SECONDS = 3600;

const COLUMNS = `currency, fiscal_year_start_month::int AS fiscal_year_start_month,
  sales_threshold::float8 AS sales_threshold, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at`;

export const READ_SETTINGS_SQL = `SELECT ${COLUMNS} FROM company_settings WHERE org_id = $1`;

// Insert the row the first time, update it afterwards. A value left out ($2, $3 or $4 is null)
// keeps what is there (or the default, for a new row).
export const SAVE_SETTINGS_SQL = `
  INSERT INTO company_settings AS s (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
  VALUES ($1, coalesce($2, 'PKR'), coalesce($3::smallint, 7), coalesce($4::numeric, 100000), $5)
  ON CONFLICT (org_id) DO UPDATE SET
    currency                = coalesce($2, s.currency),
    fiscal_year_start_month = coalesce($3::smallint, s.fiscal_year_start_month),
    sales_threshold         = coalesce($4::numeric, s.sales_threshold),
    updated_at              = now(),
    updated_by              = $5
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
  // Step 19: the cache is only a speed-up. On the free plan KV allows 1,000 writes a day for the whole account; once
  // that is used up, put() throws. A failed cache write must never fail the request: the answer is already in hand.
  try {
    await env.TENANT_CACHE.put(key, JSON.stringify(settings), { expirationTtl: SETTINGS_CACHE_SECONDS });
  } catch {
    // Not cached this time; the next request reads the database again.
  }
  return { settings, from: "database" };
}

export interface SettingsChange {
  currency?: string;
  fiscal_year_start_month?: number;
  sales_threshold?: number;
}

// Saves the change (admins only: the tool checks the role first), then clears the cache entry.
export async function updateSettings(tenant: TenantContext, change: SettingsChange): Promise<CompanySettings> {
  const settings = await forTenant(
    tenant,
    async (db) => {
      const { rows } = await db.query<CompanySettings>(SAVE_SETTINGS_SQL, [
        tenant.orgId,
        change.currency ?? null,
        change.fiscal_year_start_month ?? null,
        change.sales_threshold ?? null,
        tenant.userId,
      ]);
      return rows[0];
    },
    { write: true },
  );
  await env.TENANT_CACHE.delete(tenantKey(tenant, "settings"));
  return settings;
}
