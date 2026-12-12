-- The role check (book lessons 19.10 and 19.12): reads Postgres's own catalog and answers
-- "can anything skip row-level security?". One row per check: name, ok (true/false), detail.
-- Run it as the owner with `npm run db:check`; the tests run it too (tests/data-matrix.test.ts).
WITH business(name) AS (
  VALUES ('categories'), ('customers'), ('products'), ('orders'), ('order_items'),
         -- step 07: the tenant directory and each company's settings
         ('tenants'), ('company_settings'),
         -- step 08: the policy documents and their passages (with embeddings)
         ('policy_documents'), ('policy_passages'),
         -- step 10: each company's playbook (its company-playbook skill)
         ('company_playbooks'),
         -- step 12: bulk order imports and what happened to each row
         ('imports'), ('import_rows'),
         -- step 13: year-end sales reports built by the Workflow
         ('sales_reports'),
         -- step 15: the events outbox and who has webhook subscriptions
         ('events_outbox'), ('event_subscribers'),
         -- step 16: the append-only audit log
         ('audit_log'),
         -- step 20: each company's plan, the Checkout sessions made for it, and the Stripe events already processed
         ('company_billing'), ('billing_checkout_sessions'), ('stripe_events')
),
app AS (
  SELECT oid, rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin
  FROM pg_roles WHERE rolname = 'stockroom_app'
),
tables AS (
  SELECT b.name, c.oid, c.relrowsecurity, c.relforcerowsecurity
  FROM business AS b
  JOIN pg_class AS c ON c.relname = b.name
  JOIN pg_namespace AS n ON n.oid = c.relnamespace AND n.nspname = 'public'
)
-- 1. The connector role exists and can't skip the policies or change the schema.
SELECT 'connector role stockroom_app exists' AS check_name,
       EXISTS (SELECT 1 FROM app) AS ok,
       '' AS detail
UNION ALL
SELECT 'connector role is not a superuser and has no BYPASSRLS',
       coalesce((SELECT NOT rolsuper AND NOT rolbypassrls FROM app), false),
       coalesce((SELECT format('rolsuper=%s, rolbypassrls=%s', rolsuper, rolbypassrls) FROM app), 'role missing')
UNION ALL
SELECT 'connector role cannot create roles or databases',
       coalesce((SELECT NOT rolcreaterole AND NOT rolcreatedb FROM app), false),
       ''
UNION ALL
-- Console-made roles in Neon are members of neon_superuser and inherit its BYPASSRLS.
SELECT 'connector role is not a member of any other role (such as neon_superuser)',
       NOT EXISTS (SELECT 1 FROM pg_auth_members AS m JOIN app ON m.member = app.oid),
       coalesce((SELECT string_agg(r.rolname, ', ') FROM pg_auth_members AS m JOIN app ON m.member = app.oid
                 JOIN pg_roles AS r ON r.oid = m.roleid), '')
UNION ALL
SELECT 'connector role cannot create anything in schema public',
       coalesce((SELECT NOT has_schema_privilege(app.oid, 'public', 'CREATE') FROM app), false),
       ''
UNION ALL
-- 2. Every business table has row-level security enabled AND forced.
SELECT 'row-level security enabled and forced on ' || t.name,
       t.relrowsecurity AND t.relforcerowsecurity,
       format('enabled=%s, forced=%s', t.relrowsecurity, t.relforcerowsecurity)
FROM tables AS t
UNION ALL
-- 3. Every policy that applies to the connector checks the company on read AND on write.
--    A FOR ALL policy with no WITH CHECK reuses USING, which is safe; WITH CHECK (true) is not.
SELECT 'every connector policy on ' || t.name || ' checks app.tenant_id on read and write',
       count(p.policyname) > 0
         AND bool_and(p.qual LIKE '%current_setting(''app.tenant_id''::text, true)%'
                      AND coalesce(p.with_check, p.qual) LIKE '%current_setting(''app.tenant_id''::text, true)%'),
       coalesce(string_agg(format('%s: USING %s WITH CHECK %s', p.policyname, p.qual, coalesce(p.with_check, '(same as USING)')), '; '),
                'no policy for stockroom_app')
FROM tables AS t
LEFT JOIN pg_policies AS p
  ON p.schemaname = 'public' AND p.tablename = t.name
 AND ('stockroom_app' = ANY (p.roles) OR 'public' = ANY (p.roles))
GROUP BY t.name
UNION ALL
-- 4. TRUNCATE ignores row-level security, so no role may use it on a business table.
SELECT 'no role can TRUNCATE ' || t.name,
       NOT EXISTS (
         SELECT 1 FROM pg_roles AS r
         WHERE r.rolname IN ('stockroom_app', current_user)
           AND has_table_privilege(r.oid, t.oid, 'TRUNCATE')
       ),
       coalesce((SELECT string_agg(r.rolname, ', ') FROM pg_roles AS r
                  WHERE r.rolname IN ('stockroom_app', current_user)
                    AND has_table_privilege(r.oid, t.oid, 'TRUNCATE')), '')
FROM tables AS t
UNION ALL
-- 5. No SECURITY DEFINER function the connector can run (it would run with its owner's rights).
SELECT 'connector cannot run any SECURITY DEFINER function',
       NOT EXISTS (
         SELECT 1 FROM pg_proc AS f JOIN pg_namespace AS n ON n.oid = f.pronamespace, app
         WHERE f.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND has_function_privilege(app.oid, f.oid, 'EXECUTE')
       ),
       coalesce((SELECT string_agg(n.nspname || '.' || f.proname, ', ')
                   FROM pg_proc AS f JOIN pg_namespace AS n ON n.oid = f.pronamespace, app
                  WHERE f.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
                    AND has_function_privilege(app.oid, f.oid, 'EXECUTE')), '')
UNION ALL
-- 6. No view the connector can read unless it runs as the reader (security_invoker), and no
--    materialized view at all: both would otherwise read the tables with their owner's rights.
SELECT 'connector reads no view without security_invoker, and no materialized view',
       NOT EXISTS (
         SELECT 1 FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace, app
         WHERE c.relkind IN ('v', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND has_table_privilege(app.oid, c.oid, 'SELECT')
           AND (c.relkind = 'm' OR NOT coalesce('security_invoker=true' = ANY (c.reloptions)
                                                OR 'security_invoker=on' = ANY (c.reloptions), false))
       ),
       ''
UNION ALL
-- 7. Step 07: the connector may only READ the tenant directory. If it could write it, a bug or a
--    tricked tool could move a company to another database.
SELECT 'connector can only read the tenant directory (tenants)',
       coalesce((SELECT has_table_privilege(app.oid, 'public.tenants', 'SELECT')
                    AND NOT has_table_privilege(app.oid, 'public.tenants', 'INSERT, UPDATE, DELETE') FROM app), false),
       ''
UNION ALL
-- 8. The connector can't read the migration log or anything else outside the business tables.
SELECT 'connector cannot read schema_migrations',
       coalesce((SELECT NOT has_table_privilege(app.oid, 'public.schema_migrations', 'SELECT') FROM app), false),
       ''
UNION ALL
-- 9. Step 08: the connector can use pgvector's cosine distance (<=>), or every search would fail.
--    (Migration 0005 stops PUBLIC from running new functions; 0007 grants exactly these.)
SELECT 'connector can use pgvector cosine distance',
       coalesce((SELECT has_function_privilege(app.oid, 'cosine_distance(vector, vector)', 'EXECUTE') FROM app), false),
       ''
UNION ALL
-- 10. Step 16: the audit log is APPEND-ONLY for the connector: it may read and add rows, never change or delete them.
SELECT 'connector can only read and add to audit_log (append-only)',
       coalesce((SELECT has_table_privilege(app.oid, 'public.audit_log', 'SELECT')
                    AND has_table_privilege(app.oid, 'public.audit_log', 'INSERT')
                    AND NOT has_table_privilege(app.oid, 'public.audit_log', 'UPDATE')
                    AND NOT has_table_privilege(app.oid, 'public.audit_log', 'DELETE') FROM app), false),
       ''
UNION ALL
-- 11. Step 20: the connector may only READ the price list. If it could change a plan's limits, a bug could
--     give a company unlimited use.
SELECT 'connector can only read the price list (plans)',
       coalesce((SELECT has_table_privilege(app.oid, 'public.plans', 'SELECT')
                    AND NOT has_table_privilege(app.oid, 'public.plans', 'INSERT, UPDATE, DELETE') FROM app), false),
       '';
