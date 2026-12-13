-- Stockroom Inventory's sample data for ONE company: 4 suppliers, 12 products, opening stock, a few weeks
-- of sales, and purchase orders in every status. $1 is the company (org_id). Run by `npm run db:seed`
-- (as the owner) and by the tests. Running it twice for the same company fails on the unique names,
-- so a company is never seeded twice by mistake.
-- No semicolons inside strings: the scripts split this file on ";" at the end of a line.

INSERT INTO suppliers (org_id, name, email, lead_time_days, terms) VALUES
  ($1, 'Punjab Grain Traders', 'orders@punjab-grain.example', 5, 'Net 30 days. Minimum order 50 bags. Damaged bags replaced if reported within 48 hours.'),
  ($1, 'Karachi Oil Mills', 'sales@karachi-oil.example', 7, 'Net 15 days. 2 percent discount if paid within 7 days. No returns on opened tins.'),
  ($1, 'Lahore Packaging Co', 'hello@lahore-pack.example', 10, 'Payment in advance for the first order, then Net 30. Returns accepted within 14 days.'),
  ($1, 'Indus Tea House', 'trade@indus-tea.example', 4, 'Net 30 days. Free delivery above 200 units.');

INSERT INTO products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, supplier_id)
SELECT $1, p.sku, p.name, p.unit, p.unit_cost, p.reorder_point, p.reorder_qty, s.supplier_id
FROM (VALUES
  ('RICE-5', 'Basmati Rice 5kg', 'bag', 9.50, 40, 100, 'Punjab Grain Traders'),
  ('RICE-10', 'Basmati Rice 10kg', 'bag', 18.00, 25, 60, 'Punjab Grain Traders'),
  ('ATTA-10', 'Wheat Flour 10kg', 'bag', 6.20, 50, 120, 'Punjab Grain Traders'),
  ('DAL-1', 'Red Lentils 1kg', 'pack', 1.80, 60, 150, 'Punjab Grain Traders'),
  ('OIL-5', 'Cooking Oil 5L', 'tin', 11.00, 30, 80, 'Karachi Oil Mills'),
  ('OIL-1', 'Cooking Oil 1L', 'bottle', 2.40, 80, 200, 'Karachi Oil Mills'),
  ('GHEE-1', 'Desi Ghee 1kg', 'tin', 7.50, 20, 50, 'Karachi Oil Mills'),
  ('BOX-M', 'Shipping Box Medium', 'box', 0.60, 200, 500, 'Lahore Packaging Co'),
  ('TAPE-48', 'Packing Tape 48mm', 'roll', 0.90, 50, 120, 'Lahore Packaging Co'),
  ('TEA-500', 'Black Tea 500g', 'pack', 3.20, 40, 100, 'Indus Tea House'),
  ('TEA-GRN', 'Green Tea 100 bags', 'box', 2.10, 30, 80, 'Indus Tea House'),
  ('SUGAR-5', 'Sugar 5kg', 'bag', 4.30, 45, 100, 'Punjab Grain Traders')
) AS p(sku, name, unit, unit_cost, reorder_point, reorder_qty, supplier)
JOIN suppliers s ON s.org_id = $1 AND s.name = p.supplier;

-- Opening stock, set four weeks ago.
INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, moved_at, created_by)
SELECT $1, p.product_id, o.qty, 'opening', 'Opening stock count', now() - interval '28 days', 'seed'
FROM (VALUES ('RICE-5', 160), ('RICE-10', 70), ('ATTA-10', 200), ('DAL-1', 220), ('OIL-5', 90), ('OIL-1', 260),
             ('GHEE-1', 45), ('BOX-M', 700), ('TAPE-48', 150), ('TEA-500', 120), ('TEA-GRN', 60), ('SUGAR-5', 140)) AS o(sku, qty)
JOIN products p ON p.org_id = $1 AND p.sku = o.sku;

-- Sales over the last four weeks (one line per product per week), so some products are now low or out.
INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, moved_at, created_by)
SELECT $1, p.product_id, -s.qty, 'sale', 'Weekly sales', now() - make_interval(days => s.days_ago), 'seed'
FROM (VALUES
  ('RICE-5', 35, 21), ('RICE-5', 30, 14), ('RICE-5', 32, 7), ('RICE-5', 33, 1),
  ('RICE-10', 10, 21), ('RICE-10', 12, 14), ('RICE-10', 11, 7),
  ('ATTA-10', 30, 21), ('ATTA-10', 28, 14), ('ATTA-10', 31, 7),
  ('DAL-1', 25, 14), ('DAL-1', 20, 7),
  ('OIL-5', 18, 21), ('OIL-5', 20, 14), ('OIL-5', 22, 7), ('OIL-5', 30, 1),
  ('OIL-1', 40, 14), ('OIL-1', 45, 7),
  ('GHEE-1', 8, 14), ('GHEE-1', 12, 7),
  ('BOX-M', 150, 14), ('BOX-M', 140, 7),
  ('TEA-500', 20, 14), ('TEA-500', 25, 7),
  ('TEA-GRN', 30, 14), ('TEA-GRN', 30, 7),
  ('SUGAR-5', 25, 14), ('SUGAR-5', 30, 7)
) AS s(sku, qty, days_ago)
JOIN products p ON p.org_id = $1 AND p.sku = s.sku;

-- Purchase orders: one received last week, one placed and paid (waiting for delivery), one waiting for approval.
INSERT INTO purchase_orders (org_id, po_no, supplier_id, status, notes, created_by, created_at, approved_by, approved_at, placed_by, placed_at, paid_by, paid_at, received_by, received_at)
SELECT $1, v.po_no, s.supplier_id, v.status, v.notes, 'seed', now() - make_interval(days => v.days_ago),
       CASE WHEN v.status IN ('approved', 'placed', 'paid', 'received') THEN 'seed' END,
       CASE WHEN v.status IN ('approved', 'placed', 'paid', 'received') THEN now() - make_interval(days => v.days_ago - 1) END,
       CASE WHEN v.status IN ('placed', 'paid', 'received') THEN 'seed' END,
       CASE WHEN v.status IN ('placed', 'paid', 'received') THEN now() - make_interval(days => v.days_ago - 1) END,
       CASE WHEN v.status IN ('paid', 'received') THEN 'seed' END,
       CASE WHEN v.status IN ('paid', 'received') THEN now() - make_interval(days => v.days_ago - 1) END,
       CASE WHEN v.status = 'received' THEN 'seed' END,
       CASE WHEN v.status = 'received' THEN now() - make_interval(days => v.days_ago - 3) END
FROM (VALUES
  ('PO-1001', 'Lahore Packaging Co', 'received', 'Monthly packaging top-up', 12),
  ('PO-1002', 'Indus Tea House', 'paid', 'Please deliver before Friday', 3),
  ('PO-1003', 'Karachi Oil Mills', 'submitted', 'Oil is selling fast this month', 1)
) AS v(po_no, supplier, status, notes, days_ago)
JOIN suppliers s ON s.org_id = $1 AND s.name = v.supplier;

INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost)
SELECT $1, po.po_id, p.product_id, l.qty, p.unit_cost
FROM (VALUES ('PO-1001', 'TAPE-48', 120), ('PO-1002', 'TEA-GRN', 80), ('PO-1002', 'TEA-500', 60),
             ('PO-1003', 'OIL-5', 80), ('PO-1003', 'GHEE-1', 50)) AS l(po_no, sku, qty)
JOIN purchase_orders po ON po.org_id = $1 AND po.po_no = l.po_no
JOIN products p ON p.org_id = $1 AND p.sku = l.sku;

-- The received order's delivery went into stock.
INSERT INTO stock_movements (org_id, product_id, quantity, kind, po_id, note, moved_at, created_by)
SELECT $1, l.product_id, l.quantity, 'receipt', l.po_id, 'Delivery received', po.received_at, 'seed'
FROM purchase_order_lines l JOIN purchase_orders po ON po.org_id = l.org_id AND po.po_id = l.po_id
WHERE l.org_id = $1 AND po.status = 'received'
