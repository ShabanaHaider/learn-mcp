-- 0003: the least-privilege connector role, and row-level security forced on EVERY business table.
--
-- Two roles (book lessons 19.8 and 19.10):
--   * the OWNER role (neondb_owner) runs migrations and the seed script. Neon gives it BYPASSRLS, so it
--     never serves a request: the Worker never gets its password.
--   * the CONNECTOR role (stockroom_app) is the only role the Worker uses, through Hyperdrive. It has no
--     BYPASSRLS and can't change the schema, so the policies below always apply to it.
-- The role starts with NOLOGIN; `npm run db:app-role` gives it a random password afterwards and keeps the
-- connection string in .secrets/ (ignored by Git).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stockroom_app;

-- Exactly what the tools need. Nothing is ever deleted by a tool: a purchase order is CANCELLED (a status),
-- and a stock mistake is fixed with an adjustment, like a correcting journal entry. So: no DELETE anywhere.
GRANT SELECT, INSERT ON suppliers, products, purchase_order_lines, stock_movements TO stockroom_app;
-- UPDATE only where a status moves on (submitted -> approved -> received, or cancelled).
GRANT SELECT, INSERT, UPDATE ON purchase_orders TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON company_settings, company_playbooks TO stockroom_app;
-- The audit log is append-only: read and add, never change or delete.
GRANT SELECT, INSERT ON audit_log TO stockroom_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO stockroom_app;

-- TRUNCATE ignores row-level security, so no role keeps it.
REVOKE TRUNCATE ON suppliers, products, purchase_orders, purchase_order_lines, stock_movements,
  company_settings, company_playbooks, audit_log FROM PUBLIC, stockroom_app, CURRENT_USER;

-- No function may run with its owner's rights for the connector.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Row-level security: ENABLE turns the policies on, FORCE makes them apply to the table's owner too.
-- Each policy checks the row's company against app.tenant_id, which forTenant() sets for ONE transaction
-- (src/db.ts). current_setting(..., true) is NULL when nothing was set, and org_id = NULL is never true,
-- so a query with no company sees nothing and can write nothing: it fails closed.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers', 'products', 'purchase_orders', 'purchase_order_lines', 'stock_movements',
                           'company_settings', 'company_playbooks', 'audit_log'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL TO stockroom_app
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t || '_tenant', t);
  END LOOP;
END
$$;
