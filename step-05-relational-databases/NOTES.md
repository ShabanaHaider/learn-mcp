# Step 05 notes: Stockroom's sales data in Neon, designed to 3NF

**Live MCP URL:** https://learn-mcp-step-05.shabana-haider.workers.dev/mcp _(check it after deploying)_

## What this step does

- The server now has a real business database: **Neon Postgres**. Sign-in data stays in D1 (`learn-mcp-step-05-auth`). The KV notes tools of steps 2 to 4 are gone.
- The sales data arrived as a messy spreadsheet. Four numbered migrations (`db/migrations/`) load it and take it through **1NF, 2NF and 3NF**, ending in five tables: `categories`, `customers`, `products`, `orders` and `order_items`.
- Every business row belongs to a company (`org_id`, from the sign-in token). `org_id` is part of **every primary key and every foreign key**, so a row can never point at another company's row.
- Three new **read-only** tools, each limited to the signed-in user's company:
  - `describe_schema`: the tables, columns, keys and rules.
  - `answer_business_question`: one of ten named questions (sales summary, monthly revenue, top products, best customers, revenue by category, revenue by city, new customers by month, inactive customers, price changes, unsold products). Each is a fixed SQL query that I wrote and reviewed. The model only picks the name and the dates, which go in as parameters.
  - `compare_designs`: runs one question on the old flat spreadsheet and on the 3NF tables, and explains the differences.
- `list_company_members` (admins only) is kept from step 04.

## Neon branches

| Branch | Used for |
| --- | --- |
| `production` | Neon's default branch. Left empty. |
| `step-05` | The deployed Worker's database (secret `DATABASE_URL`). Step 06 will branch from here. |
| `dev` | My experiments, `npm run dev` and `npm test` (`.dev.vars`). |

## Tables, rows and keys, using what we built

- A **table** holds one kind of thing: `customers` holds customers, `orders` holds orders.
- A **row** is one of those things: one customer, such as Hassan Wholesale.
- A **primary key** says which row is which. In `customers` it is `(org_id, customer_id)`: the company plus a number.
- A **foreign key** points to a row in another table. `orders (org_id, customer_id)` points at `customers (org_id, customer_id)`: "this order was placed by that customer". Because `org_id` is in both, the database itself refuses an order that points at another company's customer.
- **One-to-many:** one customer has many orders; one category has many products.
- **Many-to-many:** an order has many products and a product is in many orders. `order_items` sits between them, one row per product per order.

## The flat spreadsheet and its anomalies (migration 0001)

`staging.flat_sales` has 391 rows for 158 orders (December 2025 to November 2026). Every row repeats the customer's name, email and city and the product's name, category and price. Six rows put several products in one cell (`'Turmeric Powder 200g; Red Chilli Powder 200g'`, prices `'260; 380'`).

**Update anomaly.** The same fact is stored on many rows, and the copies drift apart:

```sql
SELECT customer_email, string_agg(DISTINCT customer_city, ' / ') AS cities,
       string_agg(DISTINCT customer_name, ' / ') AS names
FROM staging.flat_sales
GROUP BY customer_email
HAVING count(DISTINCT customer_city) > 1 OR count(DISTINCT customer_name) > 1;
-- orders@hassan-wholesale.example | Hyderabad / Karachi | Hassan Wholesale
-- ali@karachi-foods.example       | Karachi             | Karachi Foods / Karachi Foods Ltd
```

Hassan Wholesale moved to Hyderabad in June 2026, so 74 rows would have to be updated, and some were not. That is why the old spreadsheet gave this customer two different cities.

**Insert anomaly.** A new product (Green Tea 100g) or a new customer (Gujranwala General Store) can't be recorded until they appear on an order, because every row is an order line:

```sql
-- There is no way to write this without inventing an order number, a date and a quantity:
INSERT INTO staging.flat_sales (order_no, order_date, customer_name, customer_email, customer_city,
                                product_name, category, unit_price, quantity)
VALUES ('???', '???', '???', '???', '???', 'Green Tea 100g', 'Beverages', '450', '???');
```

**Delete anomaly.** Quetta Grocers have only 2 rows. Deleting their old orders also deletes the only record of their email and city:

```sql
BEGIN;
DELETE FROM staging.flat_sales WHERE customer_name = 'Quetta Grocers';
SELECT count(*) FROM staging.flat_sales WHERE customer_email = 'orders@quetta-grocers.example'; -- 0: the customer is gone too
ROLLBACK; -- undo, this was only a demonstration
```

## First normal form (migration 0002)

- **Rule:** every cell holds one value, and there are no repeating groups.
- **What broke it:** `product_name`, `category`, `unit_price` and `quantity` held lists on six rows. You can't add up a quantity of `'25; 28'`.
- **Fix:** `staging.sales_1nf` splits each list into one row per product (391 rows become 399 lines) and gives each column a real type (`date`, `numeric`, `integer`) with `CHECK (quantity > 0)` and `CHECK (unit_price > 0)`. The key is **(order_no, product_name)**.

## Second normal form (migration 0003)

- **Rule:** with a composite key, every other column depends on the **whole** key.
- **What broke it:** in `sales_1nf` (key: order_no + product_name), `order_date`, `customer_name`, `customer_email` and `customer_city` depend only on `order_no`; `category` depends only on `product_name`. Only `quantity` and `unit_price` need both.
- **Fix:** three tables. `orders_2nf` (key `order_no`), `products_2nf` (key `product_name`, with today's `list_price`) and `order_lines_2nf` (key `order_no` + `product_name`, with quantity and the price paid).

## Third normal form (migration 0004)

- **Rule:** no column depends on another non-key column.
- **What broke it:** in `orders_2nf`, the customer's name and city depend on `customer_email`, not on the order. In `products_2nf`, the category is its own thing, typed as text on each product.
- **Fix:** `customers` and `categories` get their own tables, and `orders` and `products` point at them with foreign keys. Where the spreadsheet disagreed, each customer's details come from their **most recent** order (so Hassan Wholesale is in Hyderabad).
- Rules that the database enforces: `NOT NULL` on every column, `CHECK` (positive prices and quantities, lowercase email, no empty names), `UNIQUE (org_id, email)`, `UNIQUE (org_id, name)` for products and categories, and `UNIQUE (org_id, order_no)`.
- The insert anomaly is fixed: Green Tea 100g (no sales yet) and Gujranwala General Store (no orders yet) now have rows of their own.

## The copy we keep on purpose

`order_items.unit_price` repeats a price, which strict 3NF would move to `products`. We keep it on purpose: it is the price **this sale** paid. Basmati Rice went from 1,850 to 1,990 PKR in July 2026, Cooking Oil from 2,650 to 2,450 in April and Black Tea from 1,150 to 1,250 in September. If the price lived only on `products`, changing the catalog would rewrite every old invoice. `products.list_price` is today's price.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "has lines"
    products   ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        int category_id PK
        text name "unique per company"
    }
    customers {
        text org_id PK
        int customer_id PK
        text name
        text email "unique per company"
        text city
    }
    products {
        text org_id PK
        int product_id PK
        text name "unique per company"
        int category_id FK
        numeric list_price "today's price"
    }
    orders {
        text org_id PK
        int order_id PK
        text order_no "unique per company"
        int customer_id FK
        date order_date
    }
    order_items {
        text org_id PK
        int order_id PK
        int product_id PK
        int quantity
        numeric unit_price "price paid: a copy on purpose"
    }
```

## How the data gets into my company

The migrations load the sample data into a demo company, `org_demo`. `npm run db:seed <my email>` looks up my company in D1 and copies the demo data into it (`db/seed/copy-demo-company.sql`). It can safely run twice.

## Tests

16 tests pass (`npm test`, against the Neon dev branch). They cover:

- The locked door, the discovery documents, roles, and that a removed member is refused (from step 04).
- `describe_schema` lists the five tables, and every primary key and foreign key starts with `org_id`.
- Business answers: the year's summary (158 orders, 3,300,060 PKR), limits and date periods, the unsold product, inactive customers, and the price kept on each sale.
- Anything that isn't a named question (for example `SELECT * FROM customers`) or a badly typed date is refused.
- `compare_designs` shows Hassan Wholesale's two cities and the six rows the flat total misses.
- **Tenant isolation:** a second company with no data sees no rows, zero counts in `describe_schema`, and nothing in `compare_designs`. Passing another company's ID as an extra argument changes nothing.

## Test prompts I used in Claude and ChatGPT

1. "Explain how my Stockroom sales database is organised, and why it has five tables instead of one spreadsheet."
2. "Who were my best customers last month?"
3. "Show me revenue by month for 2026."
4. "Which products have changed price this year, and which haven't sold at all?"
5. "Why did the old spreadsheet show Hassan Wholesale in two different cities?"
