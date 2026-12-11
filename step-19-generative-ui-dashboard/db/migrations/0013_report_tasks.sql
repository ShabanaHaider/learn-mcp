-- 0013: year-end reports as MCP TASKS (step 14).
--
-- Step 14 puts the MCP Tasks extension in front of step 13's Workflow. The `sales_reports` row is
-- still the record of each report (the task's state is READ from it, never kept in a Worker's
-- memory), so it needs a few more facts:
--
--   label            how the period is named: "fiscal year 2025-26" or "Jun 2025 to Nov 2026"
--   orders_total     how many orders the period has, counted when the run starts, so progress
--                    can be shown as "150 of 380 orders (39%)" instead of jumping from 0 to 100
--   size_confirmed   the user's answer when a report covers MORE than 12 months: the run stops at
--   size_answered_at the new stage awaiting_confirmation and asks "this covers 18 months, run it?"
--                    (the task's input_required status). NULL until they answer.
--   cancelled_by     who cancelled the report (tasks/cancel or cancel_sales_report), or 'server'
--                    when the server cancelled it (the person was removed while it waited, or
--                    nobody answered in time)
--
-- Two new stages:
--   awaiting_confirmation  the run is paused, waiting for the user's yes or no (task: input_required)
--   cancelled              final: the user said no, cancelled it, or lost their membership while it
--                          waited; stop_reason says which (task: cancelled)
--
-- Accounting analogy: before a junior spends a week on an 18-month pack instead of the usual
-- 12-month one, they ask the manager "this is bigger than usual, shall I go ahead?" and write the
-- answer on the file's cover. If the manager has left the firm by the time the answer comes, the
-- job is dropped, and the cover says why.
--
-- Like every migration, this runs in EVERY tenant database (npm run db:migrate).

ALTER TABLE sales_reports
  ADD COLUMN label            text        CHECK (length(label) BETWEEN 1 AND 60),
  ADD COLUMN orders_total     integer     CHECK (orders_total >= 0),
  ADD COLUMN size_confirmed   boolean,
  ADD COLUMN size_answered_at timestamptz,
  ADD COLUMN cancelled_by     text        CHECK (cancelled_by <> '');

-- The list of stages, with the two new ones. (The old rule was created with the column in 0012,
-- so Postgres named it sales_reports_stage_check.)
ALTER TABLE sales_reports DROP CONSTRAINT sales_reports_stage_check;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_stage_check
  CHECK (stage IN ('queued', 'awaiting_confirmation', 'reading', 'awaiting_approval', 'approved', 'published',
                   'refused', 'expired', 'failed', 'cancelled'));

-- A cancelled report always says why, and who cancelled it.
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_cancelled_says_why
  CHECK (stage <> 'cancelled' OR (stop_reason IS NOT NULL AND cancelled_by IS NOT NULL));
-- An answer is recorded together with its time.
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_answer_has_time
  CHECK ((size_confirmed IS NULL) = (size_answered_at IS NULL));

-- Step 13 allowed ONE report in progress per company and fiscal year. Step 14 also builds reports
-- for any run of months (up to 24), so the rule is now one in progress per company and PERIOD:
-- asking twice for the same months returns the report already being built.
DROP INDEX sales_reports_one_in_progress;
CREATE UNIQUE INDEX sales_reports_one_in_progress ON sales_reports (org_id, period_start, period_end)
  WHERE stage IN ('queued', 'awaiting_confirmation', 'reading', 'awaiting_approval', 'approved');

COMMENT ON COLUMN sales_reports.orders_total IS 'Orders in the period, counted when the run starts (step 14): the denominator of the progress shown by tasks/get.';
COMMENT ON COLUMN sales_reports.size_confirmed IS 'The user''s answer to "this report covers more than 12 months, run it?" (step 14, the task''s input_required status).';

-- No new grants: stockroom_app could already SELECT, INSERT and UPDATE sales_reports (0012), and
-- the forced row-level security policy covers the new columns too.
