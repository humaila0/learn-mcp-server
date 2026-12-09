/**
 * The sales query layer: fixed, reviewed SQL behind every tool.
 *
 * Three rules hold here, and the tools cannot work without them:
 *   1. The model never writes SQL. Each question is a statement written in
 *      this file, reviewed like any other code, so a tool call can only pick
 *      one of the names below — never a table, filter or join of its own.
 *   2. Every business query carries the caller's org_id as $1, taken from the
 *      verified sign-in (see identity.ts), never from tool input. Rows that
 *      lack the company cannot match it, which is the query-level half of the
 *      tenant story; row-level security arrives in a later step.
 *   3. Money is formatted with to_char and dates cast to text before they
 *      leave Postgres, so results are stable strings — and every ORDER BY on
 *      money sorts the NUMERIC expression, never the formatted alias
 *      ('970.00' sorts above '9030.00' as text).
 */
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { queryForTenant, safeMessage, withTenant } from "./neon";

/** A business-rule failure the tool can explain and the model can fix. */
export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

/** The ten named business questions. The tool's enum is exactly this list. */
export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "units_sold_by_product",
  "recent_orders",
  "customers_without_orders",
  "price_drift",
] as const;
export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

/** The questions that both designs can answer, for compare_designs. */
export const COMPARE_QUESTIONS = ["line_counts", "monthly_revenue", "top_products"] as const;
export type CompareQuestion = (typeof COMPARE_QUESTIONS)[number];

/** One result row: strings (money, dates), numbers (counts), or null. */
export type Row = Record<string, string | number | null>;

/**
 * One fixed query per question. Every statement is org-scoped with $1 and
 * bounded with LIMIT, so one call cannot return an unbounded result.
 */
const QUESTION_SQL: Record<BusinessQuestion, string> = {
  // Revenue per calendar month, with how many distinct orders made it.
  monthly_revenue: `
    SELECT to_char(o.sale_date, 'YYYY-MM') AS month,
           to_char(SUM(i.unit_price * i.quantity), 'FM999999990.00') AS revenue,
           COUNT(DISTINCT o.order_id)::int AS orders
    FROM order_items AS i
    JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
    WHERE i.org_id = $1
    GROUP BY 1
    ORDER BY 1`,

  // Top 10 products by revenue, with their category and units sold.
  top_products: `
    SELECT p.product_name AS product,
           c.category_name AS category,
           to_char(SUM(i.unit_price * i.quantity), 'FM999999990.00') AS revenue,
           SUM(i.quantity)::int AS units
    FROM order_items AS i
    JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
    JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE i.org_id = $1
    GROUP BY p.product_name, c.category_name
    ORDER BY SUM(i.unit_price * i.quantity) DESC, p.product_name
    LIMIT 10`,

  // Top 10 customers by revenue, joined through the order's customer email.
  best_customers: `
    SELECT c.customer_name AS customer,
           c.customer_city AS city,
           to_char(SUM(i.unit_price * i.quantity), 'FM999999990.00') AS revenue,
           COUNT(DISTINCT o.order_id)::int AS orders
    FROM order_items AS i
    JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
    JOIN customers AS c ON c.org_id = o.org_id AND c.customer_email = o.customer_email
    WHERE i.org_id = $1
    GROUP BY c.customer_name, c.customer_city
    ORDER BY SUM(i.unit_price * i.quantity) DESC, c.customer_name
    LIMIT 10`,

  // Revenue split by category — three joins: items to products to categories.
  revenue_by_category: `
    SELECT c.category_name AS category,
           to_char(SUM(i.unit_price * i.quantity), 'FM999999990.00') AS revenue,
           COUNT(DISTINCT i.product_id)::int AS products
    FROM order_items AS i
    JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
    JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE i.org_id = $1
    GROUP BY c.category_name
    ORDER BY SUM(i.unit_price * i.quantity) DESC, c.category_name
    LIMIT 50`,

  // Revenue by the customer's city, which lives in customers only (3NF).
  revenue_by_city: `
    SELECT c.customer_city AS city,
           to_char(SUM(i.unit_price * i.quantity), 'FM999999990.00') AS revenue,
           COUNT(DISTINCT o.order_id)::int AS orders
    FROM order_items AS i
    JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
    JOIN customers AS c ON c.org_id = o.org_id AND c.customer_email = o.customer_email
    WHERE i.org_id = $1
    GROUP BY c.customer_city
    ORDER BY SUM(i.unit_price * i.quantity) DESC, c.customer_city
    LIMIT 50`,

  // Average order value per month: totals per order first (subquery), then
  // the average — averaging row values directly would weight big orders wrong.
  average_order_value: `
    SELECT month,
           to_char(AVG(total), 'FM999999990.00') AS average_order_value,
           COUNT(*)::int AS orders
    FROM (
      SELECT to_char(o.sale_date, 'YYYY-MM') AS month,
             SUM(i.unit_price * i.quantity) AS total
      FROM orders AS o
      JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.order_id, o.sale_date
    ) AS per_order
    GROUP BY month
    ORDER BY month`,

  // Units sold per product: can rank differently from revenue.
  units_sold_by_product: `
    SELECT p.product_name AS product,
           SUM(i.quantity)::int AS units,
           COUNT(*)::int AS lines
    FROM order_items AS i
    JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
    WHERE i.org_id = $1
    GROUP BY p.product_name
    ORDER BY SUM(i.quantity) DESC, p.product_name
    LIMIT 50`,

  // The 10 most recent orders with their line count and total.
  recent_orders: `
    SELECT o.order_no,
           o.sale_date::text AS sale_date,
           c.customer_name AS customer,
           COUNT(*)::int AS lines,
           to_char(SUM(i.unit_price * i.quantity), 'FM999999990.00') AS order_total
    FROM orders AS o
    JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
    JOIN customers AS c ON c.org_id = o.org_id AND c.customer_email = o.customer_email
    WHERE o.org_id = $1
    GROUP BY o.order_no, o.sale_date, c.customer_name
    ORDER BY o.sale_date DESC, o.order_no DESC
    LIMIT 10`,

  // Customers with no order: the insert anomaly's answer — in the flat
  // spreadsheet they could not exist, in customers they are ordinary rows.
  customers_without_orders: `
    SELECT c.customer_name AS customer,
           c.customer_email AS email,
           c.customer_city AS city
    FROM customers AS c
    WHERE c.org_id = $1
      AND NOT EXISTS (
        SELECT 1 FROM orders AS o
        WHERE o.org_id = c.org_id AND o.customer_email = c.customer_email
      )
    ORDER BY c.customer_name
    LIMIT 50`,

  // Lines whose charged price differs from today's catalog: the deliberate
  // copy doing its job (history must not follow a catalog change).
  price_drift: `
    SELECT o.order_no,
           o.sale_date::text AS sale_date,
           p.product_name AS product,
           to_char(i.unit_price, 'FM999999990.00') AS charged_price,
           to_char(p.unit_price, 'FM999999990.00') AS catalog_price
    FROM order_items AS i
    JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
    JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
    WHERE i.org_id = $1 AND i.unit_price <> p.unit_price
    ORDER BY o.sale_date DESC, o.order_no
    LIMIT 50`,
};

/** Runs one fixed question for one company. Never interpolates anything. */
export async function answerBusinessQuestion(
  orgId: string,
  question: BusinessQuestion,
): Promise<{ question: BusinessQuestion; rows: Row[] }> {
  try {
    const rows = await queryForTenant<Row>(env, orgId, QUESTION_SQL[question], [orgId]);
    return { question, rows };
  } catch (err) {
    // Credentials are stripped before any database error reaches the model.
    throw new Error(safeMessage(err));
  }
}

// ---------------------------------------------------------------------------
// describe_schema: catalog metadata plus this company's row counts.
// Catalog rows are schema shape, not business data — they hold no row of any
// company's sales. The counts are org-scoped like everything else.
// ---------------------------------------------------------------------------

/** The five final tables, in the order the walkthrough introduces them. */
const FINAL_TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

const TABLE_PURPOSES: Record<(typeof FINAL_TABLES)[number], string> = {
  customers: "One row per customer of this company; orders point at it by email.",
  categories: "Product categories, one row each.",
  products: "The catalog: one row per product, its category and its current price.",
  orders: "One row per order: when it was placed and who placed it.",
  order_items:
    "One row per product on an order: quantity and the price charged at sale time.",
};

const COLUMNS_SQL = `
  SELECT c.relname AS table_name,
         a.attname AS column_name,
         pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
         NOT a.attnotnull AS nullable
  FROM pg_attribute AS a
  JOIN pg_class AS c ON c.oid = a.attrelid
  JOIN pg_namespace AS n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname IN ('customers','categories','products','orders','order_items')
    AND a.attnum > 0
    AND NOT a.attisdropped
  ORDER BY c.relname, a.attnum`;

const KEYS_SQL = `
  SELECT con.conrelid::regclass::text AS table_name,
         con.conname AS constraint_name,
         con.contype AS kind,
         (SELECT string_agg(a.attname, ', ' ORDER BY u.ord)
            FROM unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
            JOIN pg_attribute AS a ON a.attrelid = con.conrelid AND a.attnum = u.attnum
         ) AS columns,
         con.confrelid::regclass::text AS references_table,
         (SELECT string_agg(a.attname, ', ' ORDER BY u.ord)
            FROM unnest(con.confkey) WITH ORDINALITY AS u(attnum, ord)
            JOIN pg_attribute AS a ON a.attrelid = con.confrelid AND a.attnum = u.attnum
         ) AS references_columns
  FROM pg_constraint AS con
  JOIN pg_namespace AS n ON n.oid = con.connamespace
  WHERE n.nspname = 'public'
    AND con.conrelid::regclass::text IN ('customers','categories','products','orders','order_items')
    AND con.contype IN ('p', 'u', 'f')
  ORDER BY table_name, con.contype, con.conname`;

const ORG_COUNTS_SQL = `
  SELECT 'customers' AS table_name, COUNT(*)::int AS row_count FROM customers WHERE org_id = $1
  UNION ALL SELECT 'categories', COUNT(*)::int FROM categories WHERE org_id = $1
  UNION ALL SELECT 'products', COUNT(*)::int FROM products WHERE org_id = $1
  UNION ALL SELECT 'orders', COUNT(*)::int FROM orders WHERE org_id = $1
  UNION ALL SELECT 'order_items', COUNT(*)::int FROM order_items WHERE org_id = $1
  ORDER BY table_name`;

const STAGING_COUNTS_SQL = `
  SELECT 'staging.flat_sales' AS table_name, COUNT(*)::int AS row_count FROM staging.flat_sales
  UNION ALL SELECT 'staging.flat_sales_1nf', COUNT(*)::int FROM staging.flat_sales_1nf
  UNION ALL SELECT 'staging.orders_2nf', COUNT(*)::int FROM staging.orders_2nf
  UNION ALL SELECT 'staging.products_2nf', COUNT(*)::int FROM staging.products_2nf
  UNION ALL SELECT 'staging.order_items_2nf', COUNT(*)::int FROM staging.order_items_2nf
  ORDER BY table_name`;

export interface SchemaColumn {
  name: string;
  type: string;
  nullable: boolean;
}

export interface SchemaKey {
  name: string;
  kind: string;
  columns: string[];
  references: { table: string; columns: string[] } | null;
}

export interface SchemaTable {
  name: string;
  purpose: string;
  scope: string;
  rowCount: number;
  columns: SchemaColumn[];
  keys: SchemaKey[];
}

export interface SchemaStagingTable {
  name: string;
  rowCount: number;
  note: string;
}

export interface SchemaDescription {
  tables: SchemaTable[];
  staging: SchemaStagingTable[];
}

const KIND_NAMES: Record<string, string> = {
  p: "primary key",
  u: "unique",
  f: "foreign key",
};

export async function describeSchema(orgId: string): Promise<SchemaDescription> {
  try {
    // One connection for all four catalog queries: the socket is created and
    // closed inside this tool call, never shared with another request.
    return await withTenant(env, orgId, async (client) => {
      const run = async <T>(sql: string, params?: unknown[]): Promise<T[]> => {
        const result = await client.query(sql, params);
        return result.rows as T[];
      };

      const [columns, keys, counts, staging] = await Promise.all([
        run<{ table_name: string; column_name: string; data_type: string; nullable: boolean }>(
          COLUMNS_SQL,
        ),
        run<{
          table_name: string;
          constraint_name: string;
          kind: string;
          columns: string;
          references_table: string | null;
          references_columns: string | null;
        }>(KEYS_SQL),
        run<{ table_name: string; row_count: number }>(ORG_COUNTS_SQL, [orgId]),
        run<{ table_name: string; row_count: number }>(STAGING_COUNTS_SQL),
      ]);

      const countByTable = new Map(counts.map((row) => [row.table_name, row.row_count]));

      const tables: SchemaTable[] = FINAL_TABLES.map((name) => ({
        name,
        purpose: TABLE_PURPOSES[name],
        scope: "company: every row carries your org_id, and every key includes it",
        rowCount: countByTable.get(name) ?? 0,
        columns: columns
          .filter((row) => row.table_name === name)
          .map((row) => ({
            name: row.column_name,
            type: row.data_type,
            nullable: row.nullable,
          })),
        keys: keys
          .filter((row) => row.table_name === name)
          .map((row) => ({
            name: row.constraint_name,
            kind: KIND_NAMES[row.kind] ?? row.kind,
            columns: (row.columns ?? "").split(", ").filter(Boolean),
            references:
              row.kind === "f" && row.references_table
                ? {
                    table: row.references_table,
                    columns: (row.references_columns ?? "").split(", ").filter(Boolean),
                  }
                : null,
          })),
      }));

      const stagingTables: SchemaStagingTable[] = staging.map((row) => ({
        name: row.table_name,
        rowCount: row.row_count,
        note: "shared teaching data: the flat spreadsheet and the 1NF/2NF stages, with no company column",
      }));

      return { tables, staging: stagingTables };
    });
  } catch (err) {
    throw new Error(safeMessage(err));
  }
}

// ---------------------------------------------------------------------------
// compare_designs: the same question against both designs.
//
// The flat spreadsheet has no org_id — that absence is one of its flaws — so
// its rows are matched to the company through the customers table: a flat row
// belongs to this company when its customer_email is one of this company's
// customers. The normalized side is org-scoped directly.
// ---------------------------------------------------------------------------

const FLAT_SCOPE = `f.customer_email IN (SELECT customer_email FROM customers WHERE org_id = $1)`;

const COMPARE_SQL: Record<CompareQuestion, { flat: string; normalized: string }> = {
  line_counts: {
    flat: `
      SELECT COUNT(*)::int AS flat_rows,
             COUNT(*) FILTER (WHERE position(',' IN f.product_name) > 0)::int AS bundle_rows
      FROM staging.flat_sales AS f
      WHERE ${FLAT_SCOPE}`,
    normalized: `
      SELECT COUNT(*)::int AS normalized_rows
      FROM order_items
      WHERE org_id = $1`,
  },
  monthly_revenue: {
    flat: `
      SELECT to_char(f.sale_date, 'YYYY-MM') AS month,
             to_char(SUM(f.unit_price * f.quantity), 'FM999999990.00') AS revenue
      FROM staging.flat_sales AS f
      WHERE ${FLAT_SCOPE}
      GROUP BY 1
      ORDER BY 1`,
    normalized: QUESTION_SQL.monthly_revenue,
  },
  top_products: {
    flat: `
      SELECT f.product_name AS product,
             to_char(SUM(f.unit_price * f.quantity), 'FM999999990.00') AS revenue
      FROM staging.flat_sales AS f
      WHERE ${FLAT_SCOPE}
      GROUP BY f.product_name
      ORDER BY SUM(f.unit_price * f.quantity) DESC, f.product_name
      LIMIT 10`,
    normalized: QUESTION_SQL.top_products,
  },
};

export interface DesignComparison {
  question: CompareQuestion;
  flat: Row[];
  normalized: Row[];
  differences: string[];
  anomalies: string[];
}

/** Turns one question's two result sets into plain-language findings. */
function explain(question: CompareQuestion, flat: Row[], normalized: Row[]): {
  differences: string[];
  anomalies: string[];
} {
  const differences: string[] = [];
  const anomalies: string[] = [];

  if (question === "line_counts") {
    const flatRows = Number(flat[0]?.flat_rows ?? 0);
    const normalizedRows = Number(normalized[0]?.normalized_rows ?? 0);
    const bundles = Number(flat[0]?.bundle_rows ?? 0);
    differences.push(
      `flat: ${flatRows} row(s), normalized: ${normalizedRows} row(s) ` +
        `(difference ${normalizedRows - flatRows})`,
    );
    if (bundles > 0) {
      anomalies.push(
        `${bundles} flat row(s) hold several products in one cell, for example ` +
          `'Laundry Powder 1kg, Shampoo 400ml'. Each becomes one row per product in the ` +
          `normalized design, which is exactly the ${normalizedRows - flatRows}-row gap.`,
      );
    }
  }

  if (question === "monthly_revenue") {
    const flatByMonth = new Map(flat.map((row) => [String(row.month), String(row.revenue)]));
    const normByMonth = new Map(normalized.map((row) => [String(row.month), String(row.revenue)]));
    for (const [month, revenue] of flatByMonth) {
      const other = normByMonth.get(month);
      if (other === undefined) differences.push(`${month}: only the flat design has revenue (${revenue})`);
      else if (other !== revenue) differences.push(`${month}: flat ${revenue} vs normalized ${other}`);
    }
    for (const [month, revenue] of normByMonth) {
      if (!flatByMonth.has(month)) {
        differences.push(`${month}: only the normalized design has revenue (${revenue})`);
      }
    }
    if (differences.length === 0) {
      anomalies.push(
        `Revenue agrees for all ${flat.length} month(s): the bundle cells happen to carry the ` +
          `sum of their parts, so the totals do not drift — but the flat table still cannot say ` +
          `which product earned each month.`,
      );
    }
  }

  if (question === "top_products") {
    const flatByProduct = new Map(flat.map((row) => [String(row.product), String(row.revenue)]));
    const normByProduct = new Map(
      normalized.map((row) => [String(row.product), String(row.revenue)]),
    );
    const onlyFlat = [...flatByProduct.keys()].filter((name) => !normByProduct.has(name));
    const onlyNormalized = [...normByProduct.keys()].filter((name) => !flatByProduct.has(name));
    const shared = [...flatByProduct.keys()].filter((name) => normByProduct.has(name));
    const drifted = shared.filter((name) => flatByProduct.get(name) !== normByProduct.get(name));

    for (const name of onlyFlat) {
      differences.push(`'${name}' appears only in the flat design (one cell, two products)`);
    }
    for (const name of onlyNormalized) {
      differences.push(`'${name}' appears only in the normalized design`);
    }
    if (drifted.length > 0) {
      differences.push(
        `revenue differs for ${drifted.length} shared product(s): a bundle's money sits under ` +
          `the bundle cell in the flat design and is split to each product in the normalized one`,
      );
    }
    if (onlyFlat.length > 0) {
      anomalies.push(
        `The flat design invents products such as '${onlyFlat[0]}' from multi-product cells, ` +
          `so any ranking built on it misattributes revenue to names no catalog contains.`,
      );
    }
    if (differences.length === 0) {
      anomalies.push("Both designs rank the products identically for this company.");
    }
  }

  return { differences, anomalies };
}

export async function compareDesigns(
  orgId: string,
  question: CompareQuestion,
): Promise<DesignComparison> {
  try {
    // One connection for both sides of the comparison, opened and closed
    // inside this tool call.
    return await withTenant(env, orgId, async (client) => {
      const run = async (sql: string): Promise<Row[]> => {
        const result = await client.query(sql, [orgId]);
        return result.rows as Row[];
      };
      const [flat, normalized] = await Promise.all([
        run(COMPARE_SQL[question].flat),
        run(COMPARE_SQL[question].normalized),
      ]);
      return { question, flat, normalized, ...explain(question, flat, normalized) };
    });
  } catch (err) {
    throw new Error(safeMessage(err));
  }
}

// ---------------------------------------------------------------------------
// list_orders: this company's orders, newest first, one page at a time.
//
// The filters are fixed fragments written here — the model only fills in
// values, never SQL — and every value is a parameter. All eight parameters
// are always sent, NULL when a filter is unused, so the statement keeps one
// shape: the prepared plan stays stable and the numbering never shifts.
//
// The cursor is keyset pagination on (sale_date, order_id), not OFFSET: a
// page never repeats or skips a row when another order arrives between two
// calls, because the next page starts strictly after the last row seen.
// ---------------------------------------------------------------------------

export interface OrderFilters {
  dateFrom?: string;
  dateTo?: string;
  customer?: string;
  product?: string;
  pageSize?: number;
  cursor?: string;
}

export interface OrderListPage {
  orders: Row[];
  nextCursor: string | null;
}

/** True for a real calendar day in YYYY-MM-DD form (2026-02-30 is not one). */
export function isValidDateString(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** The cursor is opaque to the model but checked here before it reaches SQL. */
const CURSOR_PATTERN =
  /^(\d{4}-\d{2}-\d{2})\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function encodeCursor(saleDate: string, orderId: string): string {
  return btoa(`${saleDate}|${orderId}`);
}

function decodeCursor(cursor: string): { date: string; id: string } {
  const invalid = new ToolError(
    "INVALID_CURSOR",
    "That cursor was not issued by this tool. Start again without a cursor and page forward from the first page.",
  );
  let decoded: string;
  try {
    decoded = atob(cursor);
  } catch {
    throw invalid;
  }
  const match = CURSOR_PATTERN.exec(decoded);
  if (!match || !isValidDateString(match[1])) throw invalid;
  return { date: match[1], id: match[2].toLowerCase() };
}

const LIST_ORDERS_SQL = `
  SELECT o.order_no,
         o.sale_date::text AS sale_date,
         o.order_id::text AS order_id,
         c.customer_name AS customer,
         COUNT(*)::int AS lines,
         to_char(SUM(i.unit_price * i.quantity), 'FM999999990.00') AS total
  FROM orders AS o
  JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
  JOIN customers AS c ON c.org_id = o.org_id AND c.customer_email = o.customer_email
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.sale_date >= $2::date)
    AND ($3::date IS NULL OR o.sale_date <= $3::date)
    AND ($4::text IS NULL OR o.customer_email = $4 OR c.customer_name ILIKE '%' || $4 || '%')
    AND ($5::text IS NULL OR EXISTS (
          SELECT 1 FROM order_items AS fi
          JOIN products AS fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
          WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id
            AND fp.product_name ILIKE '%' || $5 || '%'))
    AND ($6::text IS NULL OR (o.sale_date, o.order_id) < ($6::date, $7::uuid))
  GROUP BY o.order_no, o.sale_date, o.order_id, c.customer_name
  ORDER BY o.sale_date DESC, o.order_id DESC
  LIMIT $8`;

/**
 * One page of this company's orders. The page holds at most `pageSize`
 * orders; `nextCursor` is set only when more rows exist beyond the page.
 */
export async function listOrders(orgId: string, filters: OrderFilters): Promise<OrderListPage> {
  const pageSize = Math.min(Math.max(filters.pageSize ?? 10, 1), 25);
  const cursor = filters.cursor ? decodeCursor(filters.cursor) : null;

  try {
    const rows = await queryForTenant<Row>(env, orgId, LIST_ORDERS_SQL, [
      orgId,
      filters.dateFrom ?? null,
      filters.dateTo ?? null,
      filters.customer ?? null,
      filters.product ?? null,
      cursor?.date ?? null,
      cursor?.id ?? null,
      pageSize + 1, // one extra row reveals whether another page exists
    ]);

    const hasMore = rows.length > pageSize;
    const page = hasMore ? rows.slice(0, pageSize) : rows;
    const last = page[page.length - 1];
    return {
      // order_id exists only to build the cursor; the model does not need it.
      orders: page.map(({ order_id: _orderId, ...row }) => row),
      nextCursor: hasMore && last ? encodeCursor(String(last.sale_date), String(last.order_id)) : null,
    };
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new Error(safeMessage(err));
  }
}

// ---------------------------------------------------------------------------
// get_sales_summary: grouped totals with an optional period.
//
// The three groupings reuse the joins and aggregates behind
// answer_business_question — monthly_revenue, top_products and
// best_customers — plus the same date bounds as list_orders, and one extra
// query for the overall totals so the summary can state them exactly.
// ---------------------------------------------------------------------------

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

export interface SalesSummary {
  groupBy: SummaryGroup;
  columns: string[];
  rows: Row[];
  totals: { revenue: string; units: number; orders: number };
}

const SUMMARY_PERIOD = `
    AND ($2::date IS NULL OR o.sale_date >= $2::date)
    AND ($3::date IS NULL OR o.sale_date <= $3::date)`;

const SUMMARY_TOTALS_SQL = `
  SELECT to_char(COALESCE(SUM(i.unit_price * i.quantity), 0), 'FM999999990.00') AS revenue,
         COALESCE(SUM(i.quantity), 0)::int AS units,
         COUNT(DISTINCT o.order_id)::int AS orders
  FROM order_items AS i
  JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
  WHERE i.org_id = $1${SUMMARY_PERIOD}`;

const SUMMARY_BY_MONTH_SQL = `
  SELECT to_char(o.sale_date, 'YYYY-MM') AS month,
         to_char(SUM(i.unit_price * i.quantity), 'FM999999990.00') AS revenue,
         COUNT(DISTINCT o.order_id)::int AS orders,
         SUM(i.quantity)::int AS units
  FROM order_items AS i
  JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
  WHERE i.org_id = $1${SUMMARY_PERIOD}
  GROUP BY 1
  ORDER BY 1`;

const SUMMARY_BY_PRODUCT_SQL = `
  SELECT p.product_name AS product,
         to_char(SUM(i.unit_price * i.quantity), 'FM999999990.00') AS revenue,
         SUM(i.quantity)::int AS units,
         COUNT(DISTINCT o.order_id)::int AS orders
  FROM order_items AS i
  JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
  JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
  WHERE i.org_id = $1${SUMMARY_PERIOD}
  GROUP BY p.product_name
  ORDER BY SUM(i.unit_price * i.quantity) DESC, p.product_name
  LIMIT 50`;

const SUMMARY_BY_CUSTOMER_SQL = `
  SELECT c.customer_name AS customer,
         to_char(SUM(i.unit_price * i.quantity), 'FM999999990.00') AS revenue,
         SUM(i.quantity)::int AS units,
         COUNT(DISTINCT o.order_id)::int AS orders
  FROM order_items AS i
  JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
  JOIN customers AS c ON c.org_id = o.org_id AND c.customer_email = o.customer_email
  WHERE i.org_id = $1${SUMMARY_PERIOD}
  GROUP BY c.customer_name
  ORDER BY SUM(i.unit_price * i.quantity) DESC, c.customer_name
  LIMIT 50`;

const SUMMARY_SQL: Record<SummaryGroup, { sql: string; columns: string[] }> = {
  month: { sql: SUMMARY_BY_MONTH_SQL, columns: ["month", "revenue", "orders", "units"] },
  product: { sql: SUMMARY_BY_PRODUCT_SQL, columns: ["product", "revenue", "units", "orders"] },
  customer: { sql: SUMMARY_BY_CUSTOMER_SQL, columns: ["customer", "revenue", "units", "orders"] },
};

/** Grouped totals for one company and one optional period, in one transaction. */
export async function getSalesSummary(
  orgId: string,
  groupBy: SummaryGroup,
  dateFrom?: string,
  dateTo?: string,
): Promise<SalesSummary> {
  try {
    return await withTenant(env, orgId, async (client) => {
      const params = [orgId, dateFrom ?? null, dateTo ?? null];
      const [grouped, totals] = await Promise.all([
        client.query(SUMMARY_SQL[groupBy].sql, params),
        client.query(SUMMARY_TOTALS_SQL, params),
      ]);
      const total = totals.rows[0] as { revenue: string; units: number; orders: number };
      return {
        groupBy,
        columns: SUMMARY_SQL[groupBy].columns,
        rows: grouped.rows as Row[],
        totals: {
          revenue: String(total.revenue),
          units: Number(total.units),
          orders: Number(total.orders),
        },
      };
    });
  } catch (err) {
    throw new Error(safeMessage(err));
  }
}

// ---------------------------------------------------------------------------
// create_order: one order and its lines, written in a single transaction.
//
// Design rules that the tests pin down:
//   - The input never carries a price. The current catalog price is read
//     here and copied into each line (the deliberate copy from step 5), so a
//     later catalog change can never rewrite what this order charged.
//   - Everything is validated before the first INSERT; any failure after it
//     rolls the whole thing back, so a half-written order cannot exist.
//   - "Not found" says the same thing whether the row is missing or belongs
//     to another company: row-level security makes the two cases identical,
//     and a distinct message would confirm a foreign row exists (lesson 19.10).
// ---------------------------------------------------------------------------

export interface CreateOrderItem {
  productId?: string;
  productName?: string;
  quantity: number;
}

export interface CreateOrderInput {
  customerEmail: string;
  saleDate?: string;
  items: CreateOrderItem[];
}

export interface CreatedOrder {
  order_no: string;
  sale_date: string;
  customer_email: string;
  total: string;
  items: { product_name: string; quantity: number; unit_price: string }[];
}

/**
 * Next free SO-#### number for this company. order_no is unique per org, so
 * two orders created at the same instant can collide; the unique index turns
 * that into a retryable ORDER_NO_CONFLICT instead of a duplicate order.
 */
async function nextOrderNo(client: Client, orgId: string): Promise<string> {
  const { rows } = await client.query(
    `SELECT 'SO-' || lpad(
              (COALESCE(MAX(NULLIF(substring(order_no FROM '^SO-([0-9]+)$'), '')::bigint), 0) + 1)::text,
               4, '0') AS order_no
       FROM orders
      WHERE org_id = $1`,
    [orgId],
  );
  return String((rows[0] as { order_no: string }).order_no);
}

export async function createOrder(orgId: string, input: CreateOrderInput): Promise<CreatedOrder> {
  try {
    return await withTenant(env, orgId, async (client) => {
      // 1. The customer must exist for this company. Another company's
      //    customer row cannot be seen from this transaction, so guessing an
      //    address cannot attach an order to someone else's customer.
      const customer = await client.query(
        "SELECT customer_email FROM customers WHERE org_id = $1 AND customer_email = $2",
        [orgId, input.customerEmail],
      );
      if (customer.rows.length === 0) {
        throw new ToolError(
          "CUSTOMER_NOT_FOUND",
          "No customer with that email exists for this company. Check the address, or create the customer before ordering.",
        );
      }

      // 2. Resolve every product before the first INSERT, reading the price
      //    that each line will copy.
      const lines: {
        productId: string;
        productName: string;
        unitPrice: string;
        quantity: number;
      }[] = [];
      for (const item of input.items) {
        const byId = item.productId !== undefined;
        const needle = byId ? item.productId : item.productName;
        const { rows } = await client.query(
          byId
            ? "SELECT product_id, product_name, unit_price::text AS unit_price FROM products WHERE org_id = $1 AND product_id = $2::uuid"
            : "SELECT product_id, product_name, unit_price::text AS unit_price FROM products WHERE org_id = $1 AND product_name = $2",
          [orgId, needle ?? null],
        );
        // One message covers "does not exist" and "belongs to another
        // company": row-level security makes them the same observation.
        if (rows.length === 0) {
          throw new ToolError(
            "PRODUCT_NOT_FOUND",
            "No product with that id or name exists for this company. List the catalog with describe_schema and try again.",
          );
        }
        const product = rows[0] as { product_id: string; product_name: string; unit_price: string };
        lines.push({
          productId: String(product.product_id),
          productName: product.product_name,
          unitPrice: product.unit_price,
          quantity: item.quantity,
        });
      }

      // 3. The primary key (org_id, order_id, product_id) would reject a
      //    repeated product deep inside the insert; say it plainly here.
      if (new Set(lines.map((line) => line.productId)).size !== lines.length) {
        throw new ToolError(
          "DUPLICATE_ITEM",
          "Each product may appear only once on an order. Combine the quantities into a single line.",
        );
      }

      const saleDate = input.saleDate ?? new Date().toISOString().slice(0, 10);
      const orderNo = await nextOrderNo(client, orgId);

      let orderId: string;
      try {
        const inserted = await client.query(
          "INSERT INTO orders (org_id, order_no, sale_date, customer_email) VALUES ($1, $2, $3::date, $4) RETURNING order_id",
          [orgId, orderNo, saleDate, input.customerEmail],
        );
        orderId = String((inserted.rows[0] as { order_id: string }).order_id);
      } catch (err) {
        if ((err as { code?: string }).code === "23505") {
          throw new ToolError(
            "ORDER_NO_CONFLICT",
            "Another order took this number a moment ago. Create the order again.",
          );
        }
        throw err;
      }

      const items: CreatedOrder["items"] = [];
      let total = 0;
      for (const line of lines) {
        await client.query(
          "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3::uuid, $4, $5::numeric)",
          [orgId, orderId, line.productId, line.quantity, line.unitPrice],
        );
        items.push({
          product_name: line.productName,
          quantity: line.quantity,
          unit_price: line.unitPrice,
        });
        total += Number(line.unitPrice) * line.quantity;
      }

      // withTenant commits only on success; any throw above rolls back.
      return {
        order_no: orderNo,
        sale_date: saleDate,
        customer_email: input.customerEmail,
        total: total.toFixed(2),
        items,
      };
    });
  } catch (err) {
    if (err instanceof ToolError) throw err;
    // Credentials are stripped before any database error reaches the model.
    throw new Error(safeMessage(err));
  }
}
