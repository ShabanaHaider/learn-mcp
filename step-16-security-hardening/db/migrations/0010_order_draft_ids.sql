-- 0010: remember which draft an order came from (step 11, Durable Objects).
--
-- A draft order lives in the person's UserState Durable Object and gets a random draft_id when it
-- is started. submit_draft writes the order here WITH that draft_id, then asks the object to clear
-- the draft. If the network fails between those two steps, the draft is still there and the person
-- (or the model) submits it again. Without this column that retry would create a SECOND order.
-- With it, the server first looks for an order with the same draft_id in the same company and, if
-- it finds one, returns that order instead of creating another (an "idempotent" submit).
--
-- Accounting analogy: the draft_id is the voucher number. Posting the same voucher twice is
-- refused; the ledger shows the entry that is already there.
--
-- Like every migration, this runs in EVERY tenant database (npm run db:migrate). Orders created
-- with create_order or the order form have no draft, so the column is optional (NULL).
ALTER TABLE orders ADD COLUMN source_draft_id uuid;

COMMENT ON COLUMN orders.source_draft_id IS
  'The UserState draft this order was submitted from (step 11), or NULL. Unique per company, so a retried submit_draft never makes a second order.';

-- The safety net behind the server's own check: even if two submits raced past it, the database
-- refuses a second order with the same draft in the same company. Rows without a draft (NULL)
-- are not affected. The company is part of the key, as in every key (step 06).
CREATE UNIQUE INDEX orders_org_source_draft_key
  ON orders (org_id, source_draft_id)
  WHERE source_draft_id IS NOT NULL;
