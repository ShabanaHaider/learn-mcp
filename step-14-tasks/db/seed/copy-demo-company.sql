-- Copies the demo company's sales data ('org_demo') into one real company, $1, so that a
-- person signed in to that company sees sample data in Claude and ChatGPT.
--
-- Used by scripts/seed-company.mjs and by the automated tests. Safe to run twice: rows that
-- already exist (same category name, customer email, product name, order number) are skipped
-- with ON CONFLICT DO NOTHING. The new rows get new IDs, so every lookup below matches on the
-- natural keys (names, emails, order numbers) within the target company.
--
-- Step 08: product descriptions are copied too. Their embeddings are not: npm run embed makes
-- them for the company (with the embedder you choose), together with its policies.

INSERT INTO categories (org_id, name)
SELECT $1::text, name FROM categories WHERE org_id = 'org_demo' ORDER BY category_id
ON CONFLICT (org_id, name) DO NOTHING;

INSERT INTO customers (org_id, name, email, city)
SELECT $1::text, name, email, city FROM customers WHERE org_id = 'org_demo' ORDER BY customer_id
ON CONFLICT (org_id, email) DO NOTHING;

INSERT INTO products (org_id, name, category_id, list_price, description)
SELECT $1::text, p.name, target_cat.category_id, p.list_price, p.description
FROM products AS p
JOIN categories AS demo_cat   ON demo_cat.org_id = p.org_id AND demo_cat.category_id = p.category_id
JOIN categories AS target_cat ON target_cat.org_id = $1::text AND target_cat.name = demo_cat.name
WHERE p.org_id = 'org_demo'
ORDER BY p.product_id
ON CONFLICT (org_id, name) DO NOTHING;

INSERT INTO orders (org_id, order_no, customer_id, order_date)
SELECT $1::text, o.order_no, target_cust.customer_id, o.order_date
FROM orders AS o
JOIN customers AS demo_cust   ON demo_cust.org_id = o.org_id AND demo_cust.customer_id = o.customer_id
JOIN customers AS target_cust ON target_cust.org_id = $1::text AND target_cust.email = demo_cust.email
WHERE o.org_id = 'org_demo'
ORDER BY o.order_id
ON CONFLICT (org_id, order_no) DO NOTHING;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT $1::text, target_order.order_id, target_prod.product_id, i.quantity, i.unit_price
FROM order_items AS i
JOIN orders   AS demo_order   ON demo_order.org_id = i.org_id AND demo_order.order_id = i.order_id
JOIN orders   AS target_order ON target_order.org_id = $1::text AND target_order.order_no = demo_order.order_no
JOIN products AS demo_prod    ON demo_prod.org_id = i.org_id AND demo_prod.product_id = i.product_id
JOIN products AS target_prod  ON target_prod.org_id = $1::text AND target_prod.name = demo_prod.name
WHERE i.org_id = 'org_demo'
ON CONFLICT (org_id, order_id, product_id) DO NOTHING;
