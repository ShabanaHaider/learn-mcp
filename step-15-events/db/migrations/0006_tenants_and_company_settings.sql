-- 0006: the tenant directory and each company's own settings (step 07).
--
-- Like every migration, this runs in EVERY tenant database (npm run db:migrate): the shared one
-- and each dedicated one. That keeps them identical, so the tools never need to know which one
-- they are using. Only the shared database's copy of `tenants` is ever read, though: it is the
-- directory the tenant router asks "where does this company live?".

-- ---------------------------------------------------------------------------
-- The tenant directory: which isolation tier each company is on, and for a dedicated company,
-- which database (and which Hyperdrive binding in wrangler.jsonc) holds its data.
-- A company with no row here is on the shared tier, which is where every new sign-up starts.
-- Rows are added by the owner with `npm run tenant:dedicated`, never by the Worker.
-- ---------------------------------------------------------------------------
CREATE TABLE tenants (
  org_id           text        PRIMARY KEY CHECK (org_id <> ''),
  tier             text        NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  -- The Worker's binding for the dedicated database, such as HYPERDRIVE_DEDICATED_1. The Worker
  -- only accepts bindings on its own fixed list (src/db.ts), so a bad row can't send a company
  -- anywhere else.
  database_binding text,
  -- The database's name on the Neon branch, such as stockroom_dedicated_1, for the scripts.
  database_name    text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- A shared company names no database; a dedicated one must name both.
  CHECK (
    (tier = 'shared' AND database_binding IS NULL AND database_name IS NULL)
    OR (tier = 'dedicated' AND database_binding ~ '^HYPERDRIVE_DEDICATED_[0-9]+$' AND database_name ~ '^[a-z][a-z0-9_]*$')
  )
);

COMMENT ON TABLE tenants IS
  'The tenant directory: each company''s isolation tier and, for a dedicated company, its database. No row means the shared tier.';

-- ---------------------------------------------------------------------------
-- Each company's own settings: per-company rules without per-company code (book lesson 19.11).
-- No row means the defaults below. The Worker caches them in Workers KV under
-- org:<orgId>:settings and clears that entry whenever an admin changes them.
-- ---------------------------------------------------------------------------
CREATE TABLE company_settings (
  org_id                  text          PRIMARY KEY CHECK (org_id <> ''),
  -- The company's reporting currency, as a three-letter ISO code such as PKR or USD.
  currency                text          NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  -- The month the company's financial year starts: 7 = July, as in Pakistan's tax year.
  fiscal_year_start_month smallint      NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- Orders at or above this total count as "large" for the company (later steps use it, for
  -- example to ask for confirmation before creating one).
  sales_threshold         numeric(14,2) NOT NULL DEFAULT 100000 CHECK (sales_threshold >= 0),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  updated_by              text          NOT NULL CHECK (updated_by <> '') -- the admin's user ID
);

COMMENT ON TABLE company_settings IS
  'Each company''s own settings (currency, fiscal year start, sales threshold). No row means the defaults.';

-- ---------------------------------------------------------------------------
-- What the connector may do: read its own company's directory entry (never write it), and
-- read and write its own company's settings (never delete them).
-- ---------------------------------------------------------------------------
GRANT SELECT ON tenants TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
REVOKE TRUNCATE ON tenants, company_settings FROM PUBLIC, stockroom_app, CURRENT_USER;

-- Row-level security, exactly as on the business tables (migration 0005): enabled AND forced,
-- and the company checked on read and on write.
ALTER TABLE tenants          ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants          FORCE  ROW LEVEL SECURITY;
ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenants_tenant ON tenants FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY company_settings_tenant ON company_settings FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
