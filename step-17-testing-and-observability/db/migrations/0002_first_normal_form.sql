-- 0002: first normal form (1NF).
--
-- The rule: every cell holds one value, and there are no repeating groups.
--
-- What breaks it in staging.flat_sales: product_name, category, unit_price and quantity.
-- On six rows each of those cells holds a list ('Turmeric Powder 200g; Red Chilli Powder 200g',
-- '260; 380', '25; 28'). You can't total a quantity of '25; 28', and you can't search for one
-- product without string tricks.
--
-- The fix: split every list into one row per product, and give each column a real type
-- (date, numeric, integer) so a bad value is refused instead of stored. A row is identified
-- by its order and its product together, so the primary key is (order_no, product_name):
-- a composite key, which is what the next form (2NF) is about.

CREATE TABLE staging.sales_1nf (
  order_no       text          NOT NULL,
  product_name   text          NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  category       text          NOT NULL,
  unit_price     numeric(12,2) NOT NULL CHECK (unit_price > 0),
  quantity       integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_no, product_name)
);

COMMENT ON TABLE staging.sales_1nf IS
  'The spreadsheet in first normal form: one product per row, typed columns. Still repeats customer and product details.';

-- unnest() with several arrays walks them side by side: the 1st product with the 1st
-- category, the 1st price and the 1st quantity, then the 2nd of each, and so on.
-- A row with a single product simply gives one item.
INSERT INTO staging.sales_1nf
  (order_no, product_name, order_date, customer_name, customer_email, customer_city, category, unit_price, quantity)
SELECT
  trim(f.order_no),
  trim(item.product_name),
  f.order_date::date,
  trim(f.customer_name),
  lower(trim(f.customer_email)),
  trim(f.customer_city),
  trim(item.category),
  trim(item.unit_price)::numeric(12,2),
  trim(item.quantity)::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ';'),
  string_to_array(f.category, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) AS item(product_name, category, unit_price, quantity);
