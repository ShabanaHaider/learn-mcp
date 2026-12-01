-- 0004: third normal form (3NF), the design the MCP tools are built on.
--
-- The rule: no column depends on another non-key column. Each fact is stored once, in the
-- table it describes.
--
-- What breaks it in the 2NF tables:
--   * orders_2nf: customer_name and customer_city depend on customer_email (which customer),
--     not on order_no. That is why Hassan Wholesale can have two cities and Karachi Foods
--     two spellings: the same fact is copied onto every order and the copies drift apart.
--   * products_2nf: the category is a thing of its own (a name today, later perhaps a
--     manager or a margin). Typed as text on each product, "Grains" and "Grain " would
--     become two categories.
--
-- The fix: customers and categories get their own tables, and orders and products point at
-- them with foreign keys.
--
-- Companies (tenants). Every row belongs to a company: org_id is the company ID from sign-in
-- (step 04), and it is part of every primary key and every foreign key. So a row can only
-- ever point at a row of the SAME company: an order of company A can't name a customer of
-- company B, because the database checks (org_id, customer_id) together (book lesson 19.7).
-- org_id is text because Better Auth's company IDs are text, and it can't be a foreign key
-- because the companies live in D1, a different database.
--
-- The sample data is loaded into a demo company, 'org_demo'. scripts/seed-company.mjs copies
-- it into your own company so your signed-in account can see it.
--
-- The one copy on purpose: order_items.unit_price. Strict 3NF would say "the price is a fact
-- about the product", but the price a customer PAID is a fact about that sale, and it must not
-- change when the catalog price changes. products.list_price is today's price.

CREATE TABLE categories (
  org_id      text    NOT NULL CHECK (org_id <> ''),
  category_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (name <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE customers (
  org_id      text    NOT NULL CHECK (org_id <> ''),
  customer_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (name <> ''),
  email       text    NOT NULL CHECK (email LIKE '_%@_%' AND email = lower(email)),
  city        text    NOT NULL CHECK (city <> ''),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email) -- one customer per email, per company
);

CREATE TABLE products (
  org_id      text          NOT NULL CHECK (org_id <> ''),
  product_id  integer       GENERATED ALWAYS AS IDENTITY,
  name        text          NOT NULL CHECK (name <> ''),
  category_id integer       NOT NULL,
  list_price  numeric(12,2) NOT NULL CHECK (list_price > 0), -- today's catalog price, PKR
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id      text    NOT NULL CHECK (org_id <> ''),
  order_id    integer GENERATED ALWAYS AS IDENTITY,
  order_no    text    NOT NULL CHECK (order_no <> ''), -- the number printed on the invoice
  customer_id integer NOT NULL,
  order_date  date    NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_no),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text          NOT NULL CHECK (org_id <> ''),
  order_id   integer       NOT NULL,
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  unit_price numeric(12,2) NOT NULL CHECK (unit_price > 0), -- the price paid: a copy on purpose
  PRIMARY KEY (org_id, order_id, product_id), -- a product appears once per order
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Indexes for the joins and filters the tools use. Each primary key and UNIQUE rule already
-- has an index; these cover the foreign keys and the date filter.
CREATE INDEX orders_customer_idx ON orders (org_id, customer_id);
CREATE INDEX orders_date_idx ON orders (org_id, order_date);
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);
CREATE INDEX products_category_idx ON products (org_id, category_id);

-- Descriptions the describe_schema tool reads, so the model can explain the design.
COMMENT ON TABLE categories IS 'Product categories (Grains, Beverages...). One row per category per company.';
COMMENT ON TABLE customers IS 'The shops and distributors a company sells to. Each customer''s name and city are stored once, here.';
COMMENT ON TABLE products IS 'The catalog. list_price is today''s price; the price paid on each sale is on order_items.';
COMMENT ON TABLE orders IS 'One row per sales order: which customer, and when.';
COMMENT ON TABLE order_items IS 'The lines of each order: which product, how many, and the unit price actually paid (a copy kept on purpose).';
COMMENT ON COLUMN order_items.unit_price IS 'Price per unit at the time of sale, in PKR. Deliberately copied from the catalog so past sales never change.';
COMMENT ON COLUMN products.list_price IS 'Current catalog price per unit, in PKR.';
COMMENT ON COLUMN customers.city IS 'The customer''s current city (the most recent one in the imported spreadsheet).';

-- ---------------------------------------------------------------------------
-- Load the demo company from the 2NF tables.
-- ---------------------------------------------------------------------------

INSERT INTO categories (org_id, name)
SELECT DISTINCT 'org_demo', category FROM staging.products_2nf ORDER BY 2;

-- The 3NF decision for conflicting copies: a customer's name and city are taken from their
-- most recent order. Hassan Wholesale moved to Hyderabad in June 2026, and "Karachi Foods"
-- is the spelling on their latest order.
INSERT INTO customers (org_id, name, email, city)
SELECT 'org_demo', customer_name, customer_email, customer_city
FROM (
  SELECT DISTINCT ON (customer_email) customer_name, customer_email, customer_city, order_date
  FROM staging.orders_2nf
  ORDER BY customer_email, order_date DESC, order_no DESC
) AS latest
ORDER BY customer_name;

INSERT INTO products (org_id, name, category_id, list_price)
SELECT 'org_demo', p.product_name, c.category_id, p.list_price
FROM staging.products_2nf AS p
JOIN categories AS c ON c.org_id = 'org_demo' AND c.name = p.category
ORDER BY p.product_name;

INSERT INTO orders (org_id, order_no, customer_id, order_date)
SELECT 'org_demo', o.order_no, c.customer_id, o.order_date
FROM staging.orders_2nf AS o
JOIN customers AS c ON c.org_id = 'org_demo' AND c.email = o.customer_email
ORDER BY o.order_no;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT 'org_demo', o.order_id, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf AS l
JOIN orders   AS o ON o.org_id = 'org_demo' AND o.order_no = l.order_no
JOIN products AS p ON p.org_id = 'org_demo' AND p.name = l.product_name;

-- Two rows the flat spreadsheet could never hold (the insert anomaly, fixed): a product that
-- hasn't sold yet, and a new customer who hasn't ordered yet.
INSERT INTO products (org_id, name, category_id, list_price)
SELECT 'org_demo', 'Green Tea 100g', category_id, 450
FROM categories WHERE org_id = 'org_demo' AND name = 'Beverages';

INSERT INTO customers (org_id, name, email, city)
VALUES ('org_demo', 'Gujranwala General Store', 'manager@gujranwala-general.example', 'Gujranwala');
