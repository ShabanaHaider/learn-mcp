-- Sample data for the CLIENT in CLIENT.md: a UK Amazon FBA seller of Brita water filters. One supplier
-- (Brita, bought direct at bulk prices), 26 products (pitchers, bottles and filters), opening stock of 300 to
-- 400 each, four weeks of Amazon sales, and purchase orders in every status. Costs are in GBP: set the
-- company's currency to GBP and its approval limit to 2,000 by chat. $1 is the company (org_id).
-- Loaded by `npm run db:seed you@example.com brita`. It can only be loaded once per company.
-- No semicolons inside strings: the scripts split this file on ";" at the end of a line.

INSERT INTO suppliers (org_id, name, email, lead_time_days, terms) VALUES
  ($1, 'Brita UK', 'trade-orders@brita-uk.example', 10, 'Net 30 days. Bulk discount on orders over 500 units. VAT at 20 percent is charged on the invoice and reclaimed on the VAT return. Delivery to the prep centre in about 10 days.');

INSERT INTO products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, supplier_id)
SELECT $1, p.sku, p.name, 'unit', p.unit_cost, p.reorder_point, p.reorder_qty, s.supplier_id
FROM (VALUES
  ('DAN6-BLU', 'Brita Danali 6-cup pitcher Blue', 45.00, 60, 200),
  ('DAN6-GRY', 'Brita Danali 6-cup pitcher Grey', 45.00, 60, 200),
  ('DAN6-WHT', 'Brita Danali 6-cup pitcher White', 45.00, 60, 200),
  ('DAN10-BLU', 'Brita Danali 10-cup pitcher Blue', 52.00, 60, 200),
  ('DAN10-GRY', 'Brita Danali 10-cup pitcher Grey', 52.00, 60, 200),
  ('DAN10-WHT', 'Brita Danali 10-cup pitcher White', 52.00, 60, 200),
  ('TAH6-BLU', 'Brita Tahoe 6-cup pitcher Blue', 52.00, 60, 200),
  ('TAH6-GRY', 'Brita Tahoe 6-cup pitcher Grey', 52.00, 60, 200),
  ('TAH6-WHT', 'Brita Tahoe 6-cup pitcher White', 52.00, 60, 200),
  ('TAH10-BLU', 'Brita Tahoe 10-cup pitcher Blue', 60.00, 60, 200),
  ('TAH10-GRY', 'Brita Tahoe 10-cup pitcher Grey', 60.00, 60, 200),
  ('TAH10-WHT', 'Brita Tahoe 10-cup pitcher White', 60.00, 60, 200),
  ('PB20-BLU', 'Brita Prime bottle 20oz Blue', 15.00, 80, 300),
  ('PB20-GRY', 'Brita Prime bottle 20oz Grey', 15.00, 80, 300),
  ('PB20-WHT', 'Brita Prime bottle 20oz White', 15.00, 80, 300),
  ('PB26-BLU', 'Brita Prime bottle 26oz Blue', 16.00, 80, 300),
  ('PB26-GRY', 'Brita Prime bottle 26oz Grey', 16.00, 80, 300),
  ('PB26-WHT', 'Brita Prime bottle 26oz White', 16.00, 80, 300),
  ('PB32-BLU', 'Brita Prime bottle 32oz Blue', 17.00, 80, 300),
  ('PB32-GRY', 'Brita Prime bottle 32oz Grey', 17.00, 80, 300),
  ('PB32-WHT', 'Brita Prime bottle 32oz White', 17.00, 80, 300),
  ('PB36-BLU', 'Brita Prime bottle 36oz Blue', 18.00, 80, 300),
  ('PB36-GRY', 'Brita Prime bottle 36oz Grey', 18.00, 80, 300),
  ('PB36-WHT', 'Brita Prime bottle 36oz White', 18.00, 80, 300),
  ('ELITE-PIT', 'Brita Elite filter for pitchers', 10.00, 100, 400),
  ('ELITE-BOT', 'Brita Elite filter for bottles', 8.00, 100, 400)
) AS p(sku, name, unit_cost, reorder_point, reorder_qty)
JOIN suppliers s ON s.org_id = $1 AND s.name = 'Brita UK';

-- Opening stock, counted four weeks ago: 300 to 400 of each.
INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, moved_at, created_by)
SELECT $1, p.product_id, o.qty, 'opening', 'Opening stock count at Amazon', now() - interval '28 days', 'seed'
FROM (VALUES
  ('DAN6-BLU', 300), ('DAN6-GRY', 320), ('DAN6-WHT', 300), ('DAN10-BLU', 350), ('DAN10-GRY', 300), ('DAN10-WHT', 320),
  ('TAH6-BLU', 300), ('TAH6-GRY', 300), ('TAH6-WHT', 300), ('TAH10-BLU', 380), ('TAH10-GRY', 340), ('TAH10-WHT', 300),
  ('PB20-BLU', 350), ('PB20-GRY', 300), ('PB20-WHT', 300), ('PB26-BLU', 400), ('PB26-GRY', 350), ('PB26-WHT', 300),
  ('PB32-BLU', 400), ('PB32-GRY', 380), ('PB32-WHT', 300), ('PB36-BLU', 300), ('PB36-GRY', 300), ('PB36-WHT', 300),
  ('ELITE-PIT', 400), ('ELITE-BOT', 400)
) AS o(sku, qty)
JOIN products p ON p.org_id = $1 AND p.sku = o.sku;

-- Four weeks of Amazon sales (one line per product per week). Summer is coming: the 32oz and 36oz bottles and
-- the 10-cup pitchers sell fastest, so some are now low or out. Slow sellers (white 6-cup pitchers) barely move.
INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, moved_at, created_by)
SELECT $1, p.product_id, -s.qty, 'sale', 'Weekly Amazon sales', now() - make_interval(days => s.days_ago), 'seed'
FROM (VALUES
  ('DAN10-BLU', 70, 21), ('DAN10-BLU', 75, 14), ('DAN10-BLU', 80, 7), ('DAN10-BLU', 85, 1),
  ('DAN10-GRY', 60, 21), ('DAN10-GRY', 65, 14), ('DAN10-GRY', 70, 7),
  ('TAH10-BLU', 90, 21), ('TAH10-BLU', 95, 14), ('TAH10-BLU', 100, 7), ('TAH10-BLU', 95, 1),
  ('TAH10-GRY', 70, 21), ('TAH10-GRY', 80, 14), ('TAH10-GRY', 85, 7), ('TAH10-GRY', 60, 1),
  ('DAN6-BLU', 40, 14), ('DAN6-BLU', 45, 7),
  ('DAN6-GRY', 35, 14), ('DAN6-GRY', 30, 7),
  ('DAN6-WHT', 5, 14), ('DAN6-WHT', 4, 7),
  ('TAH6-WHT', 6, 14), ('TAH6-WHT', 5, 7),
  ('PB32-BLU', 90, 21), ('PB32-BLU', 100, 14), ('PB32-BLU', 110, 7), ('PB32-BLU', 100, 1),
  ('PB32-GRY', 80, 21), ('PB32-GRY', 95, 14), ('PB32-GRY', 100, 7), ('PB32-GRY', 70, 1),
  ('PB36-BLU', 70, 21), ('PB36-BLU', 75, 14), ('PB36-BLU', 80, 7),
  ('PB26-BLU', 60, 14), ('PB26-BLU', 70, 7),
  ('PB20-BLU', 40, 14), ('PB20-BLU', 45, 7),
  ('ELITE-PIT', 90, 21), ('ELITE-PIT', 95, 14), ('ELITE-PIT', 100, 7),
  ('ELITE-BOT', 60, 14), ('ELITE-BOT', 70, 7)
) AS s(sku, qty, days_ago)
JOIN products p ON p.org_id = $1 AND p.sku = s.sku;

-- Purchase orders: one received two weeks ago, one approved (on its way to the prep centre), and one big
-- pre-summer order above the 2,000 GBP approval limit, waiting for the owner.
INSERT INTO purchase_orders (org_id, po_no, supplier_id, status, notes, created_by, created_at, approved_by, approved_at, placed_by, placed_at, paid_by, paid_at, received_by, received_at)
SELECT $1, v.po_no, s.supplier_id, v.status, v.notes, 'seed', now() - make_interval(days => v.days_ago),
       CASE WHEN v.status IN ('approved', 'placed', 'paid', 'received') THEN 'seed' END,
       CASE WHEN v.status IN ('approved', 'placed', 'paid', 'received') THEN now() - make_interval(days => v.days_ago - 1) END,
       CASE WHEN v.status IN ('placed', 'paid', 'received') THEN 'seed' END,
       CASE WHEN v.status IN ('placed', 'paid', 'received') THEN now() - make_interval(days => v.days_ago - 1) END,
       CASE WHEN v.status IN ('paid', 'received') THEN 'seed' END,
       CASE WHEN v.status IN ('paid', 'received') THEN now() - make_interval(days => v.days_ago - 1) END,
       CASE WHEN v.status = 'received' THEN 'seed' END,
       CASE WHEN v.status = 'received' THEN now() - make_interval(days => v.days_ago - 11) END
FROM (VALUES
  ('PO-1001', 'received', 'Filter top-up for the prep centre', 25),
  ('PO-1002', 'approved', 'Deliver to the prep centre, FBA labels needed', 4),
  ('PO-1003', 'submitted', 'Pre-summer bottles: bulk discount if over 500 units', 1)
) AS v(po_no, status, notes, days_ago)
JOIN suppliers s ON s.org_id = $1 AND s.name = 'Brita UK';

INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost)
SELECT $1, po.po_id, p.product_id, l.qty, p.unit_cost
FROM (VALUES ('PO-1001', 'ELITE-BOT', 100), ('PO-1002', 'TAH10-BLU', 60), ('PO-1002', 'ELITE-PIT', 100),
             ('PO-1003', 'PB32-BLU', 300), ('PO-1003', 'PB32-GRY', 250)) AS l(po_no, sku, qty)
JOIN purchase_orders po ON po.org_id = $1 AND po.po_no = l.po_no
JOIN products p ON p.org_id = $1 AND p.sku = l.sku;

-- The received order's delivery went into stock.
INSERT INTO stock_movements (org_id, product_id, quantity, kind, po_id, note, moved_at, created_by)
SELECT $1, l.product_id, l.quantity, 'receipt', l.po_id, 'Delivery received at the prep centre', po.received_at, 'seed'
FROM purchase_order_lines l JOIN purchase_orders po ON po.org_id = l.org_id AND po.po_id = l.po_id
WHERE l.org_id = $1 AND po.status = 'received'
