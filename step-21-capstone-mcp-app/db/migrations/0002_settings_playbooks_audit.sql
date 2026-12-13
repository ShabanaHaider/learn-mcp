-- 0002: each company's settings, its reorder playbook (the company-playbook skill), and the audit log.

-- ---------------------------------------------------------------------------
-- Company settings (book lesson 19.11): per-company rules without per-company code. No row means the
-- defaults. The Worker caches them in Workers KV under org:<orgId>:settings and clears that entry
-- whenever a manager changes them.
-- ---------------------------------------------------------------------------
CREATE TABLE company_settings (
  org_id      text        PRIMARY KEY CHECK (org_id <> ''),
  -- The currency every cost is in, as a three-letter ISO code such as USD or PKR.
  currency    text        NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text        NOT NULL CHECK (updated_by <> '')
);

-- ---------------------------------------------------------------------------
-- The company's reorder playbook, written by a manager with update_company_playbook and served ONLY to
-- that company as its company-playbook skill (src/playbook.ts, src/skills.ts). Short lines only: no line
-- breaks, control characters or backticks, so a line can't break out of the quoted block in the skill.
-- ---------------------------------------------------------------------------
CREATE TABLE company_playbooks (
  org_id          text          PRIMARY KEY CHECK (org_id <> ''),
  -- A purchase order above this total needs a manager's approval before it is sent. NULL: every order does.
  approval_limit  numeric(14,2) CHECK (approval_limit IS NULL OR approval_limit >= 0),
  reorder_rules   text[]        NOT NULL DEFAULT '{}' CHECK (cardinality(reorder_rules) <= 10),
  approvers       text[]        NOT NULL DEFAULT '{}' CHECK (cardinality(approvers) <= 8),
  updated_at      timestamptz   NOT NULL DEFAULT now(),
  updated_by      text          NOT NULL CHECK (updated_by <> ''),
  CHECK (array_to_string(reorder_rules, '') !~ '[[:cntrl:]`]' AND array_to_string(approvers, '') !~ '[[:cntrl:]`]')
);

-- ---------------------------------------------------------------------------
-- The audit log: one row per tool call (who, which tool, outcome, a short reason code). Never the call's
-- arguments or results. Append-only for the connector (migration 0003).
-- ---------------------------------------------------------------------------
CREATE TABLE audit_log (
  org_id     text        NOT NULL CHECK (org_id <> ''),
  id         bigint      GENERATED ALWAYS AS IDENTITY,
  at         timestamptz NOT NULL DEFAULT now(),
  user_id    text        NOT NULL CHECK (user_id <> ''),
  client_id  text        NOT NULL CHECK (client_id <> ''),
  tool       text        NOT NULL CHECK (length(tool) BETWEEN 1 AND 100),
  outcome    text        NOT NULL CHECK (outcome IN ('ok', 'error', 'refused', 'confirmation_requested', 'declined')),
  detail     text        NOT NULL DEFAULT '' CHECK (length(detail) <= 120 AND detail ~ '^[A-Za-z0-9_=:., -]*$'),
  request_id text        NOT NULL CHECK (request_id <> ''),
  PRIMARY KEY (org_id, id)
);
CREATE INDEX audit_log_recent_idx ON audit_log (org_id, id DESC);
