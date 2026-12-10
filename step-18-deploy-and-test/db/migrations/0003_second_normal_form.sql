-- 0003: second normal form (2NF).
--
-- The rule: in a table with a composite key, every other column depends on the WHOLE key,
-- not on part of it.
--
-- What breaks it in staging.sales_1nf, whose key is (order_no, product_name):
--   * order_date, customer_name, customer_email and customer_city depend only on order_no.
--     They are repeated on every line of the same order.
--   * category depends only on product_name. It is repeated on every line that sells it.
-- Only quantity and unit_price depend on the whole key (this product, in this order).
--
-- The fix: give each part of the key its own table, and keep only whole-key facts on the line.
--   orders_2nf:      one row per order    (key: order_no)
--   products_2nf:    one row per product  (key: product_name)
--   order_lines_2nf: one row per line     (key: order_no + product_name), quantity and price
--
-- unit_price stays on the line, on purpose: it is the price THIS order paid, which can differ
-- from today's catalog price (Basmati Rice went from 1,850 to 1,990 in July 2026). The
-- products table keeps the current price as list_price.

CREATE TABLE staging.orders_2nf (
  order_no       text PRIMARY KEY,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL
);

CREATE TABLE staging.products_2nf (
  product_name text PRIMARY KEY,
  category     text          NOT NULL,
  list_price   numeric(12,2) NOT NULL CHECK (list_price > 0)
);

CREATE TABLE staging.order_lines_2nf (
  order_no     text          NOT NULL REFERENCES staging.orders_2nf (order_no),
  product_name text          NOT NULL REFERENCES staging.products_2nf (product_name),
  quantity     integer       NOT NULL CHECK (quantity > 0),
  unit_price   numeric(12,2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (order_no, product_name)
);

COMMENT ON TABLE staging.orders_2nf IS 'Second normal form: one row per order. Customer details still repeat on every order (fixed by 3NF).';
COMMENT ON TABLE staging.products_2nf IS 'Second normal form: one row per product, with its category name and current list price.';
COMMENT ON TABLE staging.order_lines_2nf IS 'Second normal form: one row per order line, with only the facts that depend on order and product together.';

-- DISTINCT ON keeps the first row of each group, in the ORDER BY order. Every line of an
-- order carries the same date and customer, so any line of the order will do.
INSERT INTO staging.orders_2nf (order_no, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT ON (order_no) order_no, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY order_no, product_name;

-- A product's current list price is the price on its most recent sale.
INSERT INTO staging.products_2nf (product_name, category, list_price)
SELECT DISTINCT ON (product_name) product_name, category, unit_price
FROM staging.sales_1nf
ORDER BY product_name, order_date DESC, order_no DESC;

INSERT INTO staging.order_lines_2nf (order_no, product_name, quantity, unit_price)
SELECT order_no, product_name, quantity, unit_price
FROM staging.sales_1nf;
