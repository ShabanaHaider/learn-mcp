-- 0015: the AUDIT LOG (step 16): a record of who called which tool, when, and what came of it.
--
-- Accounting picture: this is the company's LEDGER OF ACTIVITY. Entries are only ever added, never
-- changed and never rubbed out: the connector role (stockroom_app) gets INSERT and SELECT on this
-- table and nothing else. A person who steals the server's database login can read it and add to
-- it, but can't tidy away their own tracks.
--
-- What a row holds: the company, the person, the app (client), the tool, the outcome and a SHORT
-- reason code. It never holds the tool's arguments or results: those can contain customers' names,
-- phone numbers or secrets, and a log must not become a second copy of the data (book lesson 18.16).
--
-- Like every migration, this runs in EVERY tenant database (npm run db:migrate).

CREATE TABLE audit_log (
  org_id     text        NOT NULL CHECK (org_id <> ''),
  id         bigint      GENERATED ALWAYS AS IDENTITY,
  at         timestamptz NOT NULL DEFAULT now(),
  user_id    text        NOT NULL CHECK (user_id <> ''),
  client_id  text        NOT NULL CHECK (client_id <> ''),
  tool       text        NOT NULL CHECK (length(tool) BETWEEN 1 AND 100),
  -- ok                      the tool ran and succeeded
  -- error                   the tool ran and reported a problem (bad input, not found, database trouble...)
  -- refused                 the server refused before running it (role, scope, rate limit, missing tool rule)
  -- confirmation_requested  a dangerous tool asked the person to confirm; nothing was changed
  -- declined                the person said no, typed the wrong word, or the confirmation was stale
  outcome    text        NOT NULL CHECK (outcome IN ('ok', 'error', 'refused', 'confirmation_requested', 'declined')),
  -- A short code such as "insufficient_scope" or "rate_limited", or "instruction_like=2" when 2 values
  -- in the answer looked like instructions. Never free text from users.
  detail     text        NOT NULL DEFAULT '' CHECK (length(detail) <= 120 AND detail ~ '^[A-Za-z0-9_=:., -]*$'),
  request_id text        NOT NULL CHECK (request_id <> ''),
  PRIMARY KEY (org_id, id)
);

CREATE INDEX audit_log_recent_idx ON audit_log (org_id, id DESC);

COMMENT ON TABLE audit_log IS
  'Step 16: append-only record of tool calls (who, which tool, outcome). Never holds arguments, results or personal data.';

-- Append-only: write new rows and read them, nothing else. No UPDATE, no DELETE, no TRUNCATE.
GRANT SELECT, INSERT ON audit_log TO stockroom_app;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON audit_log FROM CURRENT_USER;

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE  ROW LEVEL SECURITY;

CREATE POLICY audit_log_tenant ON audit_log FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
