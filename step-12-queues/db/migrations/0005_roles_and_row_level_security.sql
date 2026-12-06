-- 0005: a least-privilege role for the server, and row-level security on every business table.
--
-- Two roles from now on (book lessons 19.8 and 19.10):
--   * the OWNER role (neondb_owner, the one in .dev.vars) runs migrations and the seed script.
--     It is the role Neon created with the project. Neon gives it BYPASSRLS, so it never
--     serves a request: the Worker never even gets its password.
--   * the CONNECTOR role (stockroom_app) is the only role the Worker uses, through Hyperdrive.
--     It can read and write business rows, but it can't change the schema, can't TRUNCATE,
--     and has no BYPASSRLS, so the policies below always apply to it.
--
-- Why the connector is made here with SQL and not in the Neon console: roles made in the
-- console are members of neon_superuser and can skip row-level security. A role made with
-- CREATE ROLE gets only what we grant it.
--
-- The role starts with NOLOGIN and no password, because a password must never be written in
-- a file that is committed. `npm run db:app-role` gives it a random password afterwards and
-- saves the connection string in .secrets/ (ignored by Git).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

COMMENT ON ROLE stockroom_app IS
  'The MCP server''s connector role (through Hyperdrive): reads and writes business rows of the company set in app.tenant_id, nothing else.';

-- ---------------------------------------------------------------------------
-- What the connector may do. Least privilege: exactly what the tools need, nothing more.
-- ---------------------------------------------------------------------------

-- Nobody but the owner may create tables or functions in our schemas.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON categories, customers, products, orders, order_items TO stockroom_app;
-- The ID columns are GENERATED AS IDENTITY, which draws numbers from a sequence.
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO stockroom_app;

-- compare_designs reads the sample spreadsheet. It is shared teaching material with no
-- company column (the same for everyone), so the connector may read that one table, and only read.
GRANT USAGE ON SCHEMA staging TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;

-- TRUNCATE empties a whole table and row-level security does NOT apply to it, so no role
-- keeps that right: not the connector (it was never granted), not the owner, not PUBLIC.
REVOKE TRUNCATE ON categories, customers, products, orders, order_items FROM PUBLIC, stockroom_app, CURRENT_USER;

-- A SECURITY DEFINER function runs with its owner's rights and so skips the policies.
-- We have none, and by default nobody may run a function we add later until we say so.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Row-level security: the database itself keeps each company's rows apart.
-- ---------------------------------------------------------------------------
--
-- ENABLE turns the policies on; FORCE makes them apply to the table's owner too, so no role we
-- connect as can skip them by accident (only a role with BYPASSRLS can).
--
-- Each policy is FOR ALL (read, insert, update, delete) and only for the connector role:
--   USING      which existing rows the connector may see, change or delete
--   WITH CHECK which rows it may write (a new row, or a row after an update)
-- Both compare the row's org_id with app.tenant_id, the company that forTenant() sets at the
-- start of every tool call's transaction (src/db.ts).
--
-- current_setting('app.tenant_id', true): the "true" means "return NULL if it was never set"
-- instead of an error. org_id = NULL is never true, so a query with no company set sees no
-- rows and can write none. That is failing closed.

ALTER TABLE categories  ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories  FORCE  ROW LEVEL SECURITY;
ALTER TABLE customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers   FORCE  ROW LEVEL SECURITY;
ALTER TABLE products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE products    FORCE  ROW LEVEL SECURITY;
ALTER TABLE orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders      FORCE  ROW LEVEL SECURITY;
ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE  ROW LEVEL SECURITY;

CREATE POLICY categories_tenant ON categories FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY customers_tenant ON customers FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY products_tenant ON products FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY orders_tenant ON orders FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY order_items_tenant ON order_items FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
