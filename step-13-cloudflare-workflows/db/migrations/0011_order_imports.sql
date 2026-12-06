-- 0011: bulk order imports that run in the background (step 12, Cloudflare Queues).
--
-- bulk_import_orders records one row in `imports`, splits the CSV into batches of 50 rows and puts
-- each batch on the order-imports queue. The Worker's queue consumer writes the orders later and
-- records what happened to EVERY row in `import_rows`: imported (with the order it made) or failed
-- (with a reason the user can act on). get_import_status reads both tables.
--
-- Accounting analogy: `imports` is the batch header slip ("Batch 7: 120 vouchers, entered by
-- Hassan"), and `import_rows` is the tick list beside it, one tick or one red note per voucher.
--
-- Why the tick list also makes retries safe: a queue delivers each message AT LEAST once, so the
-- same batch can arrive twice. The consumer skips any row that already has a line in import_rows,
-- and the primary key (company, import, row number) refuses a second line for the same row even if
-- two copies of a batch ever raced. The order and its tick are saved in the same transaction, so
-- there is never an order without a tick, or a tick without its order.
--
-- Like every migration, this runs in EVERY tenant database (npm run db:migrate).

CREATE TABLE imports (
  org_id        text        NOT NULL CHECK (org_id <> ''),
  import_id     uuid        NOT NULL,
  started_by    text        NOT NULL CHECK (started_by <> ''), -- the user ID of the admin who started it
  file_name     text        CHECK (length(file_name) BETWEEN 1 AND 100),
  rows_total    integer     NOT NULL CHECK (rows_total BETWEEN 1 AND 2000),
  batches_total integer     NOT NULL CHECK (batches_total >= 1),
  -- queued   waiting for the first batch to be processed
  -- running  at least one batch done
  -- finished every row is either imported or failed
  -- refused  stopped part-way: the person who started it lost the right to import (removed from
  --          the company, or no longer an admin), or the rows couldn't be queued. See stop_reason.
  status        text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'finished', 'refused')),
  stop_reason   text        CHECK (length(stop_reason) <= 300),
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  PRIMARY KEY (org_id, import_id),
  CHECK ((status = 'refused') = (stop_reason IS NOT NULL))
);

-- get_import_status lists a person's latest imports.
CREATE INDEX imports_started_by_idx ON imports (org_id, started_by, created_at DESC);

CREATE TABLE import_rows (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  import_id   uuid        NOT NULL,
  row_number  integer     NOT NULL CHECK (row_number >= 2), -- the CSV line, as a spreadsheet numbers it (the header is line 1)
  outcome     text        NOT NULL CHECK (outcome IN ('imported', 'failed')),
  order_id    integer,    -- the order this row became (imported rows only)
  error_code  text        CHECK (error_code IN ('bad_columns', 'bad_date', 'bad_quantity', 'unknown_customer',
                                                'ambiguous_customer', 'unknown_product', 'kept_failing')),
  error       text        CHECK (length(error) <= 300),
  processed_at timestamptz NOT NULL DEFAULT now(),
  -- The idempotency key: one line per row of an import, per company.
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  CHECK ((outcome = 'imported') = (order_id IS NOT NULL)),
  CHECK ((outcome = 'failed') = (error IS NOT NULL AND error_code IS NOT NULL))
);

COMMENT ON TABLE imports IS
  'One row per bulk order import (step 12): who started it, how many rows, and whether it finished or was refused.';
COMMENT ON TABLE import_rows IS
  'What happened to each row of an import: imported (with its order) or failed (with a reason). Its key makes a re-delivered queue message change nothing.';

-- What the connector may do. Least privilege: start an import and change its status; add a line
-- per row but never change or delete one (the tick list is a record, like an audit trail).
GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_app;
GRANT SELECT, INSERT ON import_rows TO stockroom_app;
REVOKE TRUNCATE ON imports, import_rows FROM PUBLIC, stockroom_app, CURRENT_USER;

-- Row-level security, exactly as on every other business table: enabled AND forced, and the
-- company checked on read and on write.
ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE  ROW LEVEL SECURITY;
ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE  ROW LEVEL SECURITY;

CREATE POLICY imports_tenant ON imports FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY import_rows_tenant ON import_rows FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
