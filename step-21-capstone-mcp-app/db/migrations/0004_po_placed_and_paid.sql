-- 0004: two more steps in a purchase order's life, as the client's business really works (CLIENT.md):
--   submitted -> approved -> placed (sent to the supplier) -> paid -> received, or cancelled before payment.
-- Approval is the owner's yes; placing is sending the order to the supplier; the supplier is paid; only
-- then does the delivery come, so a delivery can only be received once the order is paid. Each step keeps
-- who did it and when, like the steps before it, and the CHECKs keep the stamps and the status in step.

ALTER TABLE purchase_orders
  ADD COLUMN placed_by text,
  ADD COLUMN placed_at timestamptz,
  ADD COLUMN paid_by   text,
  ADD COLUMN paid_at   timestamptz;

-- Orders received before this change went through placing and paying outside the app: record those steps
-- at the approval time, so every received order has a complete history. Run as the owner, which may see
-- every company's rows (the migration covers all companies at once).
UPDATE purchase_orders
   SET placed_by = approved_by, placed_at = approved_at, paid_by = approved_by, paid_at = approved_at
 WHERE status = 'received';

ALTER TABLE purchase_orders
  DROP CONSTRAINT purchase_orders_status_check,
  DROP CONSTRAINT purchase_orders_check;

ALTER TABLE purchase_orders
  ADD CONSTRAINT purchase_orders_status_check
    CHECK (status IN ('submitted', 'approved', 'placed', 'paid', 'received', 'cancelled')),
  ADD CONSTRAINT purchase_orders_approved_stamps
    CHECK ((status IN ('approved', 'placed', 'paid', 'received')) = (approved_at IS NOT NULL AND approved_by IS NOT NULL) OR status = 'cancelled'),
  ADD CONSTRAINT purchase_orders_placed_stamps
    CHECK ((status IN ('placed', 'paid', 'received')) = (placed_at IS NOT NULL AND placed_by IS NOT NULL) OR status = 'cancelled'),
  -- A paid order can't be cancelled (the money has gone), so no exception for 'cancelled' here.
  ADD CONSTRAINT purchase_orders_paid_stamps
    CHECK ((status IN ('paid', 'received')) = (paid_at IS NOT NULL AND paid_by IS NOT NULL));

COMMENT ON COLUMN purchase_orders.placed_at IS 'When the approved order was sent to the supplier. The expected delivery date counts from here.';
COMMENT ON COLUMN purchase_orders.paid_at IS 'When the supplier was paid. A delivery can only be received after this.';
