-- 0009: each company's own sales playbook (step 10, Skills over MCP).
--
-- The server turns this row into the "company-playbook" skill, served only to that company's
-- users (src/playbook.ts and src/skills.ts). A company admin edits it with the
-- update_company_playbook tool. It is stored as plain DATA (a number and two short lists),
-- never as free-form instructions: the server decides how the data is shown to the model.
--
-- Like every migration, this runs in EVERY tenant database (npm run db:migrate): the shared one
-- and each dedicated one, so the playbook works the same wherever a company lives.
-- No row means "no playbook written yet": the skill is still served, and says so.
CREATE TABLE company_playbooks (
  org_id                 text          PRIMARY KEY CHECK (org_id <> ''),
  -- The revenue the company aims for each month, in its reporting currency. NULL = no target set.
  monthly_revenue_target numeric(14,2) CHECK (monthly_revenue_target >= 0),
  -- Short product terms, such as "Basmati Rice 5kg: minimum order 10 bags". Up to 10 lines.
  product_terms          text[]        NOT NULL DEFAULT '{}',
  -- The sign-off steps for a large order (at or above the sales threshold). Up to 8 lines.
  sign_off_steps         text[]        NOT NULL DEFAULT '{}',
  updated_at             timestamptz   NOT NULL DEFAULT now(),
  updated_by             text          NOT NULL CHECK (updated_by <> ''), -- the admin's user ID
  -- A second line of defence behind the tool's own checks: few, short lines, and no line breaks,
  -- control characters or backticks, so no line can break out of the quoted block the server
  -- renders it in (see renderPlaybookSkill in src/playbook.ts).
  CHECK (cardinality(product_terms) <= 10 AND length(array_to_string(product_terms, '')) <= 2000),
  CHECK (cardinality(sign_off_steps) <= 8 AND length(array_to_string(sign_off_steps, '')) <= 1600),
  CHECK (array_to_string(product_terms, ' ') !~ '[[:cntrl:]`]'),
  CHECK (array_to_string(sign_off_steps, ' ') !~ '[[:cntrl:]`]')
);

COMMENT ON TABLE company_playbooks IS
  'Each company''s own sales playbook (monthly target, product terms, sign-off steps), served as its company-playbook skill. Data, not instructions.';

-- What the connector may do: read and write its own company's playbook (never delete it).
GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_app;
REVOKE TRUNCATE ON company_playbooks FROM PUBLIC, stockroom_app, CURRENT_USER;

-- Row-level security, exactly as on every other business table: enabled AND forced, and the
-- company checked on read and on write.
ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE  ROW LEVEL SECURITY;

CREATE POLICY company_playbooks_tenant ON company_playbooks FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
