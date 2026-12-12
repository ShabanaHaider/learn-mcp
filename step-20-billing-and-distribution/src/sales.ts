// The fixed SQL behind the sales tools. Every query here was written and reviewed by a person;
// the model only picks WHICH query runs (by name) and supplies values such as dates, which
// travel as parameters ($1, $2...) and can never change the SQL itself.
//
// Two locks keep each company's rows apart, and each must hold on its own:
//   1. every query on the business tables filters on org_id = $1, the caller's company from the
//      verified token (test/data-matrix.test.ts runs every query here WITHOUT row-level
//      security to prove it), and
//   2. from step 06, row-level security in the database (db/migrations/0005), which hides
//      other companies' rows even if a query forgets lock 1. The tools run these queries
//      inside forTenant() (src/db.ts), which tells the database which company is asking.
import type { Client } from "pg";
import { query, type Row } from "./db";

// Money is summed as numeric (exact) and only turned into a JS number at the end, rounded to
// two decimals, so totals don't pick up floating-point pennies.
export const REVENUE = "round(sum(i.quantity * i.unit_price), 2)::float8";

// The date filter shared by most questions: $2 is the first day, $3 the last day, either may
// be null (no limit on that side).
export const IN_PERIOD = "o.order_date BETWEEN coalesce($2::date, '-infinity') AND coalesce($3::date, 'infinity')";

// orders joined to their lines, for this company only.
export const ORDER_LINES = `
  FROM orders AS o
  JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id`;

export interface Filters {
  orgId: string;
  startDate: string | null;
  endDate: string | null;
  limit: number;
}

export interface Question {
  title: string;
  sql: string;
  // The values for $1, $2... in order. Postgres refuses extra or missing parameters, so each
  // question lists exactly the ones its SQL uses.
  params: (f: Filters) => unknown[];
}

const periodParams = (f: Filters) => [f.orgId, f.startDate, f.endDate];
const periodAndLimit = (f: Filters) => [f.orgId, f.startDate, f.endDate, f.limit];

export const QUESTIONS = {
  sales_summary: {
    title: "Sales summary",
    sql: `
      SELECT count(DISTINCT o.order_id)::int    AS orders,
             count(DISTINCT o.customer_id)::int AS customers,
             coalesce(sum(i.quantity), 0)::int  AS units,
             coalesce(${REVENUE}, 0)            AS revenue_pkr,
             coalesce(round(sum(i.quantity * i.unit_price) / nullif(count(DISTINCT o.order_id), 0), 2)::float8, 0)
                                                AS average_order_value_pkr,
             min(o.order_date)::text            AS first_order,
             max(o.order_date)::text            AS last_order
      ${ORDER_LINES}
      WHERE o.org_id = $1 AND ${IN_PERIOD}`,
    params: periodParams,
  },
  monthly_revenue: {
    title: "Revenue by month",
    sql: `
      SELECT to_char(o.order_date, 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int  AS orders,
             ${REVENUE}                       AS revenue_pkr
      ${ORDER_LINES}
      WHERE o.org_id = $1 AND ${IN_PERIOD}
      GROUP BY 1
      ORDER BY 1`,
    params: periodParams,
  },
  top_products: {
    title: "Top products by revenue",
    sql: `
      SELECT p.name                AS product,
             c.name                AS category,
             sum(i.quantity)::int  AS units,
             ${REVENUE}            AS revenue_pkr
      ${ORDER_LINES}
      JOIN products   AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE o.org_id = $1 AND ${IN_PERIOD}
      GROUP BY p.name, c.name
      ORDER BY revenue_pkr DESC, product
      LIMIT $4`,
    params: periodAndLimit,
  },
  best_customers: {
    title: "Best customers by revenue",
    sql: `
      SELECT cu.name                          AS customer,
             cu.city                          AS city,
             count(DISTINCT o.order_id)::int  AS orders,
             ${REVENUE}                       AS revenue_pkr,
             max(o.order_date)::text          AS last_order
      ${ORDER_LINES}
      JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE o.org_id = $1 AND ${IN_PERIOD}
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY revenue_pkr DESC, customer
      LIMIT $4`,
    params: periodAndLimit,
  },
  revenue_by_category: {
    title: "Revenue by product category",
    sql: `
      SELECT c.name                AS category,
             sum(i.quantity)::int  AS units,
             ${REVENUE}            AS revenue_pkr,
             round(100 * sum(i.quantity * i.unit_price) / sum(sum(i.quantity * i.unit_price)) OVER (), 1)::float8
                                   AS share_percent
      ${ORDER_LINES}
      JOIN products   AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE o.org_id = $1 AND ${IN_PERIOD}
      GROUP BY c.name
      ORDER BY revenue_pkr DESC`,
    params: periodParams,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    sql: `
      SELECT cu.city                            AS city,
             count(DISTINCT cu.customer_id)::int AS customers,
             count(DISTINCT o.order_id)::int    AS orders,
             ${REVENUE}                         AS revenue_pkr
      ${ORDER_LINES}
      JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE o.org_id = $1 AND ${IN_PERIOD}
      GROUP BY cu.city
      ORDER BY revenue_pkr DESC`,
    params: periodParams,
  },
  new_customers_by_month: {
    title: "New customers by month of their first order",
    sql: `
      WITH first_orders AS (
        SELECT o.customer_id, min(o.order_date) AS first_order
        FROM orders AS o
        WHERE o.org_id = $1
        GROUP BY o.customer_id
      )
      SELECT to_char(f.first_order, 'YYYY-MM')               AS month,
             count(*)::int                                   AS new_customers,
             string_agg(cu.name, ', ' ORDER BY f.first_order) AS names
      FROM first_orders AS f
      JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = f.customer_id
      WHERE f.first_order BETWEEN coalesce($2::date, '-infinity') AND coalesce($3::date, 'infinity')
      GROUP BY 1
      ORDER BY 1`,
    params: periodParams,
  },
  inactive_customers: {
    title: "Customers with no order in the 90 days before the end date (or today)",
    sql: `
      SELECT cu.name                 AS customer,
             cu.city                 AS city,
             max(o.order_date)::text AS last_order,
             (coalesce($2::date, current_date) - max(o.order_date))::int AS days_since_last_order
      FROM customers AS cu
      LEFT JOIN orders AS o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
                           AND o.order_date <= coalesce($2::date, current_date)
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.name, cu.city
      HAVING max(o.order_date) IS NULL OR max(o.order_date) < coalesce($2::date, current_date) - 90
      ORDER BY max(o.order_date) NULLS FIRST, customer`,
    params: (f) => [f.orgId, f.endDate],
  },
  price_changes: {
    title: "Products sold at more than one price (sale prices are kept as they were)",
    sql: `
      SELECT p.name                                  AS product,
             p.list_price::float8                    AS list_price_now_pkr,
             min(i.unit_price)::float8               AS lowest_price_paid_pkr,
             max(i.unit_price)::float8               AS highest_price_paid_pkr,
             count(*) FILTER (WHERE i.unit_price <> p.list_price)::int AS lines_at_another_price,
             count(*)::int                           AS lines
      ${ORDER_LINES}
      JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE o.org_id = $1 AND ${IN_PERIOD}
      GROUP BY p.product_id, p.name, p.list_price
      HAVING count(DISTINCT i.unit_price) > 1
      ORDER BY product`,
    params: periodParams,
  },
  unsold_products: {
    title: "Products with no sales in the period",
    sql: `
      SELECT p.name               AS product,
             c.name               AS category,
             p.list_price::float8 AS list_price_pkr,
             (SELECT max(o2.order_date)::text
                FROM order_items AS i2
                JOIN orders AS o2 ON o2.org_id = i2.org_id AND o2.order_id = i2.order_id
               WHERE i2.org_id = p.org_id AND i2.product_id = p.product_id) AS last_sold_ever
      FROM products AS p
      JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1
        AND NOT EXISTS (
          SELECT 1
          ${ORDER_LINES}
          WHERE i.org_id = p.org_id AND i.product_id = p.product_id AND ${IN_PERIOD}
        )
      ORDER BY product`,
    params: periodParams,
  },
} satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

// A safety net: no answer sends more than this many rows into the model's context.
const MAX_ROWS = 100;

export async function answerQuestion(db: Client, name: QuestionName, filters: Filters): Promise<Row[]> {
  const q: Question = QUESTIONS[name];
  const rows = await query(db, q.sql, q.params(filters));
  return rows.slice(0, MAX_ROWS);
}

// Does this company have any sales data yet? Used to give a helpful answer instead of an
// empty table when a new company hasn't loaded the sample data.
export async function companyHasData(db: Client, orgId: string): Promise<boolean> {
  const rows = await query(db, "SELECT EXISTS (SELECT 1 FROM orders WHERE org_id = $1)::int AS has_data", [orgId]);
  return rows[0]?.has_data === 1;
}

// ---------------------------------------------------------------------------
// describe_schema: the design itself, read from Postgres's own catalog.
// ---------------------------------------------------------------------------

// The tables of the 3NF design, in the order a person would explain them.
export const BUSINESS_TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;

export interface TableDescription {
  name: string;
  description: string | null;
  yourRows: number;
  columns: { name: string; type: string; required: boolean; description: string | null }[];
  constraints: { name: string; kind: string; definition: string }[];
}

export async function describeSchema(db: Client, orgId: string): Promise<TableDescription[]> {
  const tables = [...BUSINESS_TABLES];
  const comments = await query(
    db,
    `SELECT c.relname AS name, obj_description(c.oid, 'pg_class') AS description
       FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])`,
    [tables],
  );
  const columns = await query(
    db,
    `SELECT c.relname AS table_name, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull::text AS required, col_description(c.oid, a.attnum) AS description
       FROM pg_attribute AS a
       JOIN pg_class AS c ON c.oid = a.attrelid
       JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1::text[]) AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY c.relname, a.attnum`,
    [tables],
  );
  const constraints = await query(
    db,
    `SELECT c.relname AS table_name, con.conname AS name,
            CASE con.contype WHEN 'p' THEN 'primary key' WHEN 'f' THEN 'foreign key'
                             WHEN 'u' THEN 'unique' WHEN 'c' THEN 'check' ELSE con.contype::text END AS kind,
            pg_get_constraintdef(con.oid) AS definition
       FROM pg_constraint AS con
       JOIN pg_class AS c ON c.oid = con.conrelid
       JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
      ORDER BY c.relname, array_position(ARRAY['p','f','u','c']::"char"[], con.contype), con.conname`,
    [tables],
  );
  // How many rows the CALLER'S company has in each table (never other companies' counts).
  const counts = await query(
    db,
    `SELECT (SELECT count(*) FROM categories  WHERE org_id = $1)::int AS categories,
            (SELECT count(*) FROM customers   WHERE org_id = $1)::int AS customers,
            (SELECT count(*) FROM products    WHERE org_id = $1)::int AS products,
            (SELECT count(*) FROM orders      WHERE org_id = $1)::int AS orders,
            (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS order_items`,
    [orgId],
  );

  return tables.map((table) => ({
    name: table,
    description: (comments.find((c) => c.name === table)?.description as string | null) ?? null,
    yourRows: Number(counts[0]?.[table] ?? 0),
    columns: columns
      .filter((c) => c.table_name === table)
      .map((c) => ({
        name: String(c.name),
        type: String(c.type),
        required: c.required === "true",
        description: (c.description as string | null) ?? null,
      })),
    constraints: constraints
      .filter((c) => c.table_name === table)
      .map((c) => ({ name: String(c.name), kind: String(c.kind), definition: String(c.definition) })),
  }));
}

// ---------------------------------------------------------------------------
// compare_designs: the same question against the flat spreadsheet and the 3NF tables.
// The spreadsheet (staging.flat_sales) is the demo company's sample import, shared by
// everyone as teaching material; the normalized side is always the caller's own company.
// ---------------------------------------------------------------------------

export interface Comparison {
  flat: Row[];
  normalized: Row[];
  differences: string[];
}

type Comparer = (db: Client, orgId: string) => Promise<Comparison>;

export const COMPARISONS = {
  customer_count: async (db, orgId) => {
    const flat = await query(
      db,
      `SELECT count(DISTINCT customer_name)::int  AS distinct_names,
              count(DISTINCT customer_email)::int AS distinct_emails
         FROM staging.flat_sales`,
    );
    const normalized = await query(
      db,
      `SELECT count(*)::int AS customers,
              count(*) FILTER (WHERE NOT EXISTS (
                SELECT 1 FROM orders AS o WHERE o.org_id = cu.org_id AND o.customer_id = cu.customer_id))::int
                AS customers_without_orders
         FROM customers AS cu WHERE cu.org_id = $1`,
      [orgId],
    );
    const f = flat[0] ?? {};
    const n = normalized[0] ?? {};
    return {
      flat,
      normalized,
      differences: [
        `Counting names in the spreadsheet gives ${f.distinct_names} customers, but there are only ${f.distinct_emails} different emails: one customer is spelled two ways ("Karachi Foods" and "Karachi Foods Ltd"). That is an update anomaly.`,
        `The customers table has ${n.customers} customers, each stored once. ${n.customers_without_orders} of them have no orders yet, which the spreadsheet could not record at all without inventing an order row (an insert anomaly).`,
      ],
    };
  },
  customer_cities: async (db, orgId) => {
    const flat = await query(
      db,
      `SELECT customer_email AS email,
              string_agg(DISTINCT customer_name, ' / ') AS names_seen,
              string_agg(DISTINCT customer_city, ' / ') AS cities_seen,
              count(*)::int AS rows
         FROM staging.flat_sales
        GROUP BY customer_email
       HAVING count(DISTINCT customer_city) > 1 OR count(DISTINCT customer_name) > 1
        ORDER BY customer_email`,
    );
    const emails = flat.map((r) => r.email);
    const normalized = await query(
      db,
      `SELECT name, email, city FROM customers WHERE org_id = $1 AND email = ANY($2::text[]) ORDER BY email`,
      [orgId, emails],
    );
    return {
      flat,
      normalized,
      differences: [
        `In the spreadsheet ${flat.length} customer(s) have conflicting details, because their name and city are copied onto every order line: ${flat.map((r) => `${r.email} appears as ${r.names_seen} in ${r.cities_seen}`).join("; ")}.`,
        "In 3NF the name and city are stored once, in customers, and every order points at the customer by customer_id. When we normalized, we kept the details from each customer's most recent order (Hassan Wholesale moved to Hyderabad in June 2026). A future change of city is one UPDATE of one row.",
      ],
    };
  },
  revenue_by_customer: async (db, orgId) => {
    const flat = await query(
      db,
      `SELECT customer_name AS customer,
              round(sum(unit_price::numeric * quantity::int), 2)::float8 AS revenue_pkr
         FROM staging.flat_sales
        WHERE product_name NOT LIKE '%;%'  -- rows with several products in a cell can't be totalled
        GROUP BY customer_name
        ORDER BY revenue_pkr DESC`,
    );
    const skipped = await query(db, `SELECT count(*)::int AS rows FROM staging.flat_sales WHERE product_name LIKE '%;%'`);
    const normalized = await query(
      db,
      `SELECT cu.name AS customer, ${REVENUE} AS revenue_pkr
       ${ORDER_LINES}
       JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
       WHERE o.org_id = $1
       GROUP BY cu.customer_id, cu.name
       ORDER BY revenue_pkr DESC`,
      [orgId],
    );
    const total = (rows: Row[]) => rows.reduce((sum, r) => sum + Number(r.revenue_pkr ?? 0), 0);
    return {
      flat,
      normalized,
      differences: [
        `The spreadsheet total is ${total(flat).toLocaleString("en-US")} PKR, because ${skipped[0]?.rows} row(s) hold several products in one cell ('260; 380') and can't be multiplied out. That is what first normal form fixes.`,
        "In the spreadsheet, Karachi Foods' revenue is split between two names, so neither row shows the customer's true total.",
        `The normalized total is ${total(normalized).toLocaleString("en-US")} PKR, with one row per customer.`,
      ],
    };
  },
  product_prices: async (db, orgId) => {
    const flat = await query(
      db,
      `SELECT product_name AS product, string_agg(DISTINCT unit_price, ' / ') AS prices_seen, count(*)::int AS rows
         FROM staging.flat_sales
        WHERE product_name NOT LIKE '%;%'
        GROUP BY product_name
       HAVING count(DISTINCT unit_price) > 1
        ORDER BY product_name`,
    );
    const normalized = await query(
      db,
      `SELECT p.name AS product, p.list_price::float8 AS list_price_now_pkr,
              string_agg(DISTINCT i.unit_price::text, ' / ') AS prices_paid
       ${ORDER_LINES}
       JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
       WHERE o.org_id = $1
       GROUP BY p.product_id, p.name, p.list_price
       HAVING count(DISTINCT i.unit_price) > 1
       ORDER BY product`,
      [orgId],
    );
    return {
      flat,
      normalized,
      differences: [
        "In the spreadsheet a product's price is just whatever was typed on each row, so there is no single answer to 'what does it cost now?'.",
        "In 3NF, products.list_price holds today's price once, and order_items.unit_price keeps the price each sale actually paid. That second copy breaks 3NF on purpose: past invoices must not change when the catalog price changes.",
      ],
    };
  },
} satisfies Record<string, Comparer>;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];
