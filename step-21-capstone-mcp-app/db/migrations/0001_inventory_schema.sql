-- 0001: Stockroom Inventory's business tables, normalized to third normal form (3NF).
--
-- The product is inventory and purchasing for small distributors and retailers. Five tables:
--
--   suppliers              who we buy from (one row per supplier)
--   products               what we stock (one row per product, with its reorder rule)
--   stock_movements        every change to stock: a receipt, a sale, an adjustment (one row per change)
--   purchase_orders        an order we send to a supplier (one row per order)
--   purchase_order_lines   what is on each purchase order (one row per order and product)
--
-- Why it is in 3NF (book lesson 19.5):
--   * 1NF: every column holds one value. A purchase order's products are rows in purchase_order_lines,
--     never a comma-separated list.
--   * 2NF: in purchase_order_lines (key: order + product) every column depends on the WHOLE key:
--     the quantity and the cost agreed for that product on that order.
--   * 3NF: no column depends on another non-key column. The supplier's name and terms live only in
--     suppliers, not copied onto each order; a product's cost lives in products.
--   * STOCK ON HAND IS NOT STORED. It is the sum of the product's stock movements. A stored total
--     could disagree with the movements (an update anomaly); a sum never can. Accounting picture:
--     the movements are the ledger, and stock on hand is the balance worked out from it.
--
-- Multi-tenancy (book lesson 19.7): every table carries org_id, the company the row belongs to, and
-- every key starts with it, so a foreign key can never point at another company's row. Row-level
-- security (migration 0002) makes the database itself enforce it.

CREATE TABLE suppliers (
  org_id          text     NOT NULL CHECK (org_id <> ''),
  supplier_id     integer  GENERATED ALWAYS AS IDENTITY,
  name            text     NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email           text     NOT NULL CHECK (email ~ '^[^@\s]+@[^@\s]+$'),
  -- How many days a delivery usually takes after the order is sent.
  lead_time_days  smallint NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 365),
  -- The supplier's terms (payment, returns, minimum order), as the supplier wrote them. Text that
  -- an outsider wrote: the server always quotes it as data, never as instructions (SECURITY.md).
  terms           text     NOT NULL DEFAULT '' CHECK (length(terms) <= 1000),
  PRIMARY KEY (org_id, supplier_id)
);

CREATE TABLE products (
  org_id          text          NOT NULL CHECK (org_id <> ''),
  product_id      integer       GENERATED ALWAYS AS IDENTITY,
  sku             text          NOT NULL CHECK (sku ~ '^[A-Z0-9-]{2,32}$'),
  name            text          NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  unit            text          NOT NULL DEFAULT 'unit' CHECK (length(unit) BETWEEN 1 AND 20),
  -- What one unit costs us from the preferred supplier, in the company's currency.
  unit_cost       numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  -- The reorder rule: when stock on hand falls to reorder_point or below, order reorder_qty more.
  reorder_point   integer       NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  reorder_qty     integer       NOT NULL DEFAULT 1 CHECK (reorder_qty > 0),
  supplier_id     integer       NOT NULL,
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

CREATE TABLE purchase_orders (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  po_id        integer     GENERATED ALWAYS AS IDENTITY,
  -- The number people use, such as PO-1001. Unique within the company.
  po_no        text        NOT NULL CHECK (po_no ~ '^PO-[0-9]{4,}$'),
  supplier_id  integer     NOT NULL,
  -- submitted -> approved -> received, or cancelled before it is received.
  status       text        NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'approved', 'received', 'cancelled')),
  -- A note for the supplier or the manager. Text people write: always quoted as data.
  notes        text        NOT NULL DEFAULT '' CHECK (length(notes) <= 500),
  created_by   text        NOT NULL CHECK (created_by <> ''),
  created_at   timestamptz NOT NULL DEFAULT now(),
  approved_by  text,
  approved_at  timestamptz,
  received_by  text,
  received_at  timestamptz,
  cancelled_by text,
  cancelled_at timestamptz,
  -- The draft (a Durable Object, src/user-state.ts) this order came from, so a retried submit makes ONE order.
  draft_id     uuid,
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, po_no),
  UNIQUE (org_id, draft_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id),
  -- Each status carries exactly the stamps it needs, so the history can't contradict the status.
  CHECK ((status IN ('approved', 'received')) = (approved_at IS NOT NULL AND approved_by IS NOT NULL) OR (status = 'cancelled')),
  CHECK ((status = 'received') = (received_at IS NOT NULL AND received_by IS NOT NULL)),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL))
);

CREATE TABLE purchase_order_lines (
  org_id      text          NOT NULL CHECK (org_id <> ''),
  po_id       integer       NOT NULL,
  product_id  integer       NOT NULL,
  quantity    integer       NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  -- The cost agreed on THIS order (copied from products.unit_cost when ordered). It belongs to the order
  -- line, not to the product, so a later price change never rewrites an old order (2NF).
  unit_cost   numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE TABLE stock_movements (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  movement_id  bigint      GENERATED ALWAYS AS IDENTITY,
  product_id   integer     NOT NULL,
  -- Positive adds stock (a receipt, a count that found more), negative removes it (a sale, damage).
  quantity     integer     NOT NULL CHECK (quantity <> 0 AND quantity BETWEEN -100000 AND 100000),
  kind         text        NOT NULL CHECK (kind IN ('opening', 'receipt', 'sale', 'adjustment')),
  -- Only a receipt names the purchase order it came from.
  po_id        integer,
  note         text        NOT NULL DEFAULT '' CHECK (length(note) <= 300),
  moved_at     timestamptz NOT NULL DEFAULT now(),
  created_by   text        NOT NULL CHECK (created_by <> ''),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  CHECK ((kind = 'receipt') = (po_id IS NOT NULL)),
  CHECK (kind <> 'receipt' OR quantity > 0),
  CHECK (kind <> 'sale' OR quantity < 0)
);

-- The lookups the tools make: stock on hand per product, a supplier's orders, orders by status.
-- Names are looked up ignoring capital letters ("basmati rice 5kg" finds "Basmati Rice 5kg"), so they must
-- also be unique ignoring capital letters, or one name could match two rows.
CREATE UNIQUE INDEX suppliers_name_key ON suppliers (org_id, lower(name));
CREATE UNIQUE INDEX products_name_key ON products (org_id, lower(name));
CREATE INDEX stock_movements_product_idx ON stock_movements (org_id, product_id);
CREATE INDEX purchase_orders_status_idx ON purchase_orders (org_id, status, po_id DESC);
CREATE INDEX products_supplier_idx ON products (org_id, supplier_id);

COMMENT ON TABLE suppliers IS 'Who the company buys from, with lead time and the supplier''s own terms (quoted as data).';
COMMENT ON TABLE products IS 'What the company stocks, its unit cost and its reorder rule. Stock on hand is the sum of stock_movements.';
COMMENT ON TABLE stock_movements IS 'The stock ledger: every receipt, sale and adjustment. Stock on hand = sum(quantity).';
COMMENT ON TABLE purchase_orders IS 'Orders sent to suppliers: submitted, approved by a manager, received, or cancelled.';
COMMENT ON TABLE purchase_order_lines IS 'The products, quantities and agreed unit costs on each purchase order.';
