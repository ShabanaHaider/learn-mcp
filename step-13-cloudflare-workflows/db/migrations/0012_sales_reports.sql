-- 0012: year-end sales reports, built by a Cloudflare Workflow (step 13).
--
-- start_sales_report records one row here, then starts one run (an "instance") of the
-- SalesReportWorkflow with the SAME ID. The Workflow's steps fill the row in as they go:
--
--   stage              who sets it                    what it means
--   queued             start_sales_report             the run was created and hasn't started reading yet
--   reading            each "read orders" step        reading the year's orders page by page (orders_read counts them)
--   awaiting_approval  the "save the report" step     the report is saved in `report`, waiting for an admin
--   approved           approve_report                 an admin approved; the "publish" step is about to run
--   published          the "publish" step             final: the report is published
--   refused            any step                       final: someone lost the right (removed, or no longer an admin); see stop_reason
--   expired            the run, after the wait        final: nobody approved within the time allowed
--   failed             the run, after the retries     final: a step kept failing (database down...); see stop_reason
--
-- Accounting analogy: this row is the working-paper file for one year-end pack. The Workflow is
-- the junior who prepares it in stages and writes on the cover how far they got; the manager signs
-- it off (approve_report); only then is it published.
--
-- Why the row also makes retries safe: every step writes with "set this value" (UPDATE ... SET
-- stage = 'reading', orders_read = 150), never "add to it", and the report is saved by its own key
-- (company, report ID). A step that runs twice therefore leaves exactly the same row.
--
-- Like every migration, this runs in EVERY tenant database (npm run db:migrate).

CREATE TABLE sales_reports (
  org_id        text        NOT NULL CHECK (org_id <> ''),
  report_id     uuid        NOT NULL, -- also the Workflow instance ID
  started_by    text        NOT NULL CHECK (started_by <> ''), -- the user ID of the person who asked for it
  fiscal_year   integer     NOT NULL CHECK (fiscal_year BETWEEN 2000 AND 2100), -- the calendar year the fiscal year starts in
  period_start  date        NOT NULL,
  period_end    date        NOT NULL, -- the last day included
  currency      text        NOT NULL CHECK (currency ~ '^[A-Z]{3}$'), -- from the company's settings when the report was asked for
  stage         text        NOT NULL DEFAULT 'queued'
                CHECK (stage IN ('queued', 'reading', 'awaiting_approval', 'approved', 'published', 'refused', 'expired', 'failed')),
  orders_read   integer     NOT NULL DEFAULT 0 CHECK (orders_read >= 0),
  report        jsonb,      -- the finished figures (totals, by month, top products and customers): small, never raw rows
  approved_by   text        CHECK (approved_by <> ''),
  approved_at   timestamptz,
  published_at  timestamptz,
  stop_reason   text        CHECK (length(stop_reason) <= 300),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id),
  CHECK (period_end > period_start),
  -- The figures exist from "awaiting_approval" on (a refusal or failure can come before or after).
  CHECK (stage NOT IN ('awaiting_approval', 'approved', 'published') OR report IS NOT NULL),
  -- Approved and published reports always say who approved them, and when.
  CHECK (stage NOT IN ('approved', 'published') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  CHECK ((stage = 'published') = (published_at IS NOT NULL)),
  -- A run that stopped early always says why.
  CHECK (stage NOT IN ('refused', 'expired', 'failed') OR stop_reason IS NOT NULL)
);

-- get_report_status lists the company's latest reports.
CREATE INDEX sales_reports_created_idx ON sales_reports (org_id, created_at DESC);

-- At most ONE report in progress per company and fiscal year. Asking again while one is still being
-- built or waiting for approval returns that run instead of starting a second one, even if two
-- requests arrive at the same moment (the database refuses the second row).
CREATE UNIQUE INDEX sales_reports_one_in_progress ON sales_reports (org_id, fiscal_year)
  WHERE stage IN ('queued', 'reading', 'awaiting_approval', 'approved');

COMMENT ON TABLE sales_reports IS
  'One row per year-end sales report (step 13): its stage in the Workflow, the finished figures, and who approved and published it.';

-- What the connector may do. Least privilege: create a report and move it through its stages, but
-- never delete one (a published report is a record).
GRANT SELECT, INSERT, UPDATE ON sales_reports TO stockroom_app;
REVOKE TRUNCATE ON sales_reports FROM PUBLIC, stockroom_app, CURRENT_USER;

-- Row-level security, exactly as on every other business table: enabled AND forced, and the
-- company checked on read and on write.
ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE  ROW LEVEL SECURITY;

CREATE POLICY sales_reports_tenant ON sales_reports FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
