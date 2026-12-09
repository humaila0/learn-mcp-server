import type { Client } from "@modelcontextprotocol/client";
import { randomUUID } from "node:crypto";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenant } from "../src/db/neon";
import { BUSINESS_QUESTIONS } from "../src/db/sales";
import { withOwnerTenant } from "./fixture-db";
import { connectAs, connectClient, createTestIdentity, type TestIdentity } from "./helpers";

/**
 * These tests run the real tools against the real step-06-dev branch, because
 * a mock cannot catch a wrong SQL statement (README, build prompt 2).
 *
 * Fixtures: one identity whose organization gets a copy of the demo data
 * (the same copy db:seed makes), and one fresh identity whose organization
 * has nothing — the empty one proves every query is org-scoped. The fixture
 * rows are deleted again in afterAll, so the branch is left as it was.
 *
 * Prerequisite: `npm run db:migrate` has been run against the branch, so the
 * demo data exists to copy.
 */

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

interface SchemaTable {
  name: string;
  rowCount: number;
  columns: { name: string; type: string; nullable: boolean }[];
  keys: {
    name: string;
    kind: string;
    columns: string[];
    references: { table: string; columns: string[] } | null;
  }[];
}

interface SchemaDescription {
  tables: SchemaTable[];
  staging: { name: string; rowCount: number; note: string }[];
}

interface Answer {
  question: string;
  columns: string[];
  rows: Record<string, string | number | null>[];
  rowCount: number;
}

interface Comparison {
  question: string;
  flat: Record<string, string | number | null>[];
  normalized: Record<string, string | number | null>[];
  differences: string[];
  anomalies: string[];
}

function structured<T>(result: ToolResult): T {
  expect(result.isError).toBeFalsy();
  return result.structuredContent as T;
}

function textOf(result: ToolResult): string {
  const block = result.content.find((item) => item.type === "text");
  return block && block.type === "text" ? block.text : "";
}

/** Foreign-key order first for deletes, last for inserts. */
const COPY_TABLES: [string, string][] = [
  ["categories", "category_id, category_name"],
  ["customers", "customer_id, customer_name, customer_email, customer_city"],
  ["products", "product_id, product_name, category_id, unit_price"],
  ["orders", "order_id, order_no, sale_date, customer_email"],
  ["order_items", "order_id, product_id, quantity, unit_price"],
];

let fixture: TestIdentity;
let withData: Client;
let withoutData: Client;

beforeAll(async () => {
  fixture = await createTestIdentity();

  // Fixture setup runs as the migration owner: the connector is read-mostly
  // (no INSERT/DELETE on these tables). Worker queries and RLS checks still
  // run through the connector. Source and destination rows are copied in
  // separate tenant transactions, so no transaction spans two tenants.
  const demoRows = await withOwnerTenant("demo-org", async (client) => {
    const copied = new Map<string, Record<string, unknown>[]>();
    for (const [table, columns] of COPY_TABLES) {
      const { rows } = await client.query(
        `SELECT ${columns} FROM ${table} WHERE org_id = $1`,
        ["demo-org"],
      );
      copied.set(table, rows as Record<string, unknown>[]);
    }
    return copied;
  });

  await withOwnerTenant(fixture.orgId, async (client) => {
    for (const [table, columns] of COPY_TABLES) {
      const columnNames = columns.split(", ");
      for (const row of demoRows.get(table) ?? []) {
        const values = [fixture.orgId, ...columnNames.map((column) => row[column])];
        const placeholders = values.map((_, index) => `$${index + 1}`).join(", ");
        await client.query(
          `INSERT INTO ${table} (org_id, ${columns}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
          values,
        );
      }
    }
  });

  withData = await connectAs(fixture, "step-06-fixture-client");
  withoutData = await connectClient("step-06-empty-client");
}, 60_000);

afterAll(async () => {
  await withData?.close().catch(() => {});
  await withoutData?.close().catch(() => {});
  if (fixture) {
    // Cleanup is fixture work, so it runs as the owner: the connector holds
    // no DELETE grant on any table.
    await withOwnerTenant(fixture.orgId, async (client) => {
      for (const [table] of [...COPY_TABLES].reverse()) {
        await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fixture.orgId]);
      }
    });
  }
}, 60_000);

describe("tool surface", () => {
  it("advertises exactly the sales tools and the company member tool", async () => {
    const client = await connectClient();
    try {
      const { tools } = await client.listTools();
      const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "answer_business_question",
        "compare_designs",
        "create_order",
        "describe_schema",
        "get_sales_summary",
        "list_company_members",
        "list_orders",
      ]);

      // Every tool is described, because the description is what the model reads.
      for (const tool of tools) {
        expect(tool.description?.length ?? 0).toBeGreaterThan(40);
        const writes = tool.name === "create_order";
        expect(tool.annotations).toMatchObject({ readOnlyHint: !writes, destructiveHint: false });
        if (writes) {
          // A new order is not destructive, but repeating it creates a second
          // order, so it is deliberately not idempotent either.
          expect(tool.annotations).toMatchObject({ idempotentHint: false, openWorldHint: false });
        }
      }

      // The business question is an enum of the ten fixed names — no SQL field.
      const questionSchema = byName.answer_business_question.inputSchema as {
        properties?: { question?: { enum?: string[] } };
        required?: string[];
      };
      expect(questionSchema.required).toEqual(["question"]);
      expect(questionSchema.properties?.question?.enum).toHaveLength(10);
      expect(questionSchema.properties?.question?.enum).toContain("monthly_revenue");
      expect(questionSchema.properties?.question?.enum).toContain("price_drift");

      const schemaJson = JSON.stringify(byName.answer_business_question.inputSchema);
      expect(schemaJson).not.toContain("sql");
      expect(schemaJson).not.toContain("SELECT");

      // The new tools are equally closed: filters and a cursor, never SQL —
      // and create_order offers no field where a price could be entered.
      const listJson = JSON.stringify(byName.list_orders.inputSchema);
      expect(listJson).not.toContain("sql");
      expect(listJson).not.toContain("SELECT");
      const listSchema = byName.list_orders.inputSchema as {
        properties?: { page_size?: { maximum?: number } };
      };
      expect(listSchema.properties?.page_size?.maximum).toBe(25);

      const createJson = JSON.stringify(byName.create_order.inputSchema);
      expect(createJson).not.toContain("sql");
      expect(createJson).not.toContain("SELECT");
      expect(createJson).not.toContain("unit_price");

      const summarySchema = byName.get_sales_summary.inputSchema as {
        properties?: { group_by?: { enum?: string[] } };
      };
      expect(summarySchema.properties?.group_by?.enum).toEqual(["month", "product", "customer"]);
    } finally {
      await client.close();
    }
  });
});

describe("describe_schema", () => {
  it("returns the five tables with columns, keys and org-scoped counts", async () => {
    const description = structured<SchemaDescription>(
      await withData.callTool({ name: "describe_schema", arguments: {} }),
    );

    expect(description.tables.map((table) => table.name)).toEqual([
      "customers",
      "categories",
      "products",
      "orders",
      "order_items",
    ]);

    const counts = Object.fromEntries(description.tables.map((t) => [t.name, t.rowCount]));
    expect(counts).toEqual({
      customers: 11,
      categories: 4,
      products: 9,
      orders: 140,
      order_items: 147,
    });

    const items = description.tables.find((table) => table.name === "order_items")!;
    expect(items.columns.some((column) => column.name === "unit_price")).toBe(true);
    expect(items.columns.some((column) => column.name === "quantity")).toBe(true);

    const primaryKey = items.keys.find((key) => key.kind === "primary key")!;
    expect(primaryKey.columns).toEqual(["org_id", "order_id", "product_id"]);

    const foreignKeys = items.keys.filter((key) => key.kind === "foreign key");
    expect(foreignKeys).toHaveLength(2);
    expect(foreignKeys.map((key) => key.references?.table).sort()).toEqual([
      "orders",
      "products",
      ]);
    for (const key of foreignKeys) expect(key.columns[0]).toBe("org_id");

    const flat = description.staging.find((table) => table.name === "staging.flat_sales");
    expect(flat?.rowCount).toBe(142);
    expect(flat?.note).toContain("no company column");
  });

  it("counts only the caller's company", async () => {
    const description = structured<SchemaDescription>(
      await withoutData.callTool({ name: "describe_schema", arguments: {} }),
    );
    for (const table of description.tables) expect(table.rowCount).toBe(0);
    // Shared teaching data is not company data: it stays visible either way.
    const flat = description.staging.find((table) => table.name === "staging.flat_sales");
    expect(flat?.rowCount).toBe(142);
  });
});

describe("answer_business_question", () => {
  it("answers monthly_revenue with the golden twelve months", async () => {
    const answer = structured<Answer>(
      await withData.callTool({ name: "answer_business_question", arguments: { question: "monthly_revenue" } }),
    );

    expect(answer.columns).toEqual(["month", "revenue", "orders"]);
    expect(answer.rowCount).toBe(12);
    expect(answer.rows[0]).toMatchObject({ month: "2025-12", revenue: "9450.00" });
    expect(answer.rows[11]).toMatchObject({ month: "2026-11", revenue: "6010.00" });
    const total = answer.rows.reduce((sum, row) => sum + Number(row.revenue), 0);
    expect(total).toBeCloseTo(97730, 2);
  });

  it("ranks products and customers from the golden data", async () => {
    const products = structured<Answer>(
      await withData.callTool({ name: "answer_business_question", arguments: { question: "top_products" } }),
    );
    expect(products.rowCount).toBe(9);
    expect(products.rows[0]).toMatchObject({
      product: "Laundry Powder 1kg",
      revenue: "26240.00",
    });

    const customers = structured<Answer>(
      await withData.callTool({ name: "answer_business_question", arguments: { question: "best_customers" } }),
    );
    expect(customers.rows[0]).toMatchObject({ customer: "Lahore Grocers", revenue: "11940.00" });
  });

  it("puts the actual values in the readable text, not just counts and columns", async () => {
    // Regression: the text block once read only "N row(s). Columns: ...", so
    // Claude saw row counts and column names but never a single value, even
    // though structuredContent carried the rows. The model reads the text.
    const monthlyResult = await withData.callTool({
      name: "answer_business_question",
      arguments: { question: "monthly_revenue" },
    });
    const monthly = textOf(monthlyResult);
    expect(monthly).toContain("12 row(s)");
    expect(monthly).not.toMatch(/row\(s\)\. Columns:/);
    // Every one of the twelve months appears in the text, with its revenue.
    expect((monthly.match(/month=/g) ?? []).length).toBe(12);
    expect(monthly).toContain("month=2025-12");
    expect(monthly).toContain("revenue=9450.00");
    expect(monthly).toContain("revenue=6010.00");
    // The values reach the model in both forms.
    const monthlyStructured = structured<Answer>(monthlyResult);
    expect(monthlyStructured.rows[0]).toMatchObject({ month: "2025-12", revenue: "9450.00" });

    const products = textOf(
      await withData.callTool({ name: "answer_business_question", arguments: { question: "top_products" } }),
    );
    expect(products).toContain("product=Laundry Powder 1kg");
    expect(products).toContain("revenue=26240.00");

    const customers = textOf(
      await withData.callTool({ name: "answer_business_question", arguments: { question: "best_customers" } }),
    );
    expect(customers).toContain("customer=Lahore Grocers");
    expect(customers).toContain("revenue=11940.00");
  });

  it("answers the remaining questions with their expected shapes", async () => {
    const byCategory = structured<Answer>(
      await withData.callTool({ name: "answer_business_question", arguments: { question: "revenue_by_category" } }),
    );
    expect(byCategory.rowCount).toBe(4);
    expect(byCategory.rows.map((row) => row.category).sort()).toEqual([
      "Beverages",
      "Household",
      "Personal Care",
      "Snacks",
    ]);

    const byCity = structured<Answer>(
      await withData.callTool({ name: "answer_business_question", arguments: { question: "revenue_by_city" } }),
    );
    expect(byCity.rowCount).toBe(11);

    const averages = structured<Answer>(
      await withData.callTool({ name: "answer_business_question", arguments: { question: "average_order_value" } }),
    );
    expect(averages.rowCount).toBe(12);
    expect(Number(averages.rows[0].average_order_value)).toBeGreaterThan(0);

    const units = structured<Answer>(
      await withData.callTool({ name: "answer_business_question", arguments: { question: "units_sold_by_product" } }),
    );
    expect(units.rowCount).toBe(9);

    const recent = structured<Answer>(
      await withData.callTool({ name: "answer_business_question", arguments: { question: "recent_orders" } }),
    );
    expect(recent.rowCount).toBe(10);
    expect(recent.rows[0]).toMatchObject({ order_no: "SO-1107", sale_date: "2026-11-29" });
    // Newest first: the tenth row cannot be newer than the first.
    expect(String(recent.rows[9].sale_date) <= String(recent.rows[0].sale_date)).toBe(true);

    const withoutOrders = structured<Answer>(
      await withData.callTool({ name: "answer_business_question", arguments: { question: "customers_without_orders" } }),
    );
    expect(withoutOrders.rowCount).toBe(0);

    const drift = structured<Answer>(
      await withData.callTool({ name: "answer_business_question", arguments: { question: "price_drift" } }),
    );
    expect(drift.rowCount).toBe(0);
  });

  it("refuses anything that is not one of the ten names", async () => {
    const result = await withData.callTool({
      name: "answer_business_question",
      arguments: { question: "drop_all_tables" },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result).toLowerCase()).toContain("question");
  });

  it("ignores an injected sql argument and changes no data", async () => {
    const result = await withData.callTool({
      name: "answer_business_question",
      arguments: { question: "monthly_revenue", sql: "DELETE FROM orders" },
    });
    // Either the extra key is rejected, or it is stripped and the fixed
    // monthly_revenue query runs unchanged. What must never happen is SQL.
    if (!result.isError) {
      expect(structured<Answer>(result).rowCount).toBe(12);
    }
    const [{ count }] = await withTenant(env, fixture.orgId, async (client) => {
      const { rows } = await client.query(
        "SELECT count(*)::int AS count FROM orders WHERE org_id = $1",
        [fixture.orgId],
      );
      return rows as { count: number }[];
    });
    expect(count).toBe(140);
  });

  it("returns zero rows for a company with no data", async () => {
    for (const question of BUSINESS_QUESTIONS) {
      const answer = structured<Answer>(
        await withoutData.callTool({ name: "answer_business_question", arguments: { question } }),
      );
      expect(answer.rowCount, `question ${question} must be org-scoped`).toBe(0);
    }
  });
});

describe("compare_designs", () => {
  it("shows the bundle rows as the row-count difference", async () => {
    const comparison = structured<Comparison>(
      await withData.callTool({ name: "compare_designs", arguments: { question: "line_counts" } }),
    );

    expect(comparison.flat[0]).toMatchObject({ flat_rows: 142, bundle_rows: 5 });
    expect(comparison.normalized[0]).toMatchObject({ normalized_rows: 147 });
    expect(comparison.differences[0]).toContain("difference 5");
    expect(comparison.anomalies[0]).toContain("several products in one cell");
  });

  it("shows that revenue agrees between the two designs", async () => {
    const comparison = structured<Comparison>(
      await withData.callTool({ name: "compare_designs", arguments: { question: "monthly_revenue" } }),
    );

    expect(comparison.flat).toHaveLength(12);
    expect(comparison.normalized).toHaveLength(12);
    const flatTotal = comparison.flat.reduce((sum, row) => sum + Number(row.revenue), 0);
    const normalizedTotal = comparison.normalized.reduce((sum, row) => sum + Number(row.revenue), 0);
    expect(flatTotal).toBeCloseTo(97730, 2);
    expect(normalizedTotal).toBeCloseTo(97730, 2);
    expect(comparison.differences).toEqual([]);
    expect(comparison.anomalies[0]).toContain("Revenue agrees for all 12 month(s)");
  });

  it("shows the flat design inventing bundle products", async () => {
    const comparison = structured<Comparison>(
      await withData.callTool({ name: "compare_designs", arguments: { question: "top_products" } }),
    );

    const flatProducts = comparison.flat.map((row) => String(row.product));
    const normalizedProducts = comparison.normalized.map((row) => String(row.product));

    const bundlesOnlyInFlat = flatProducts.filter((name) => name.includes(","));
    expect(bundlesOnlyInFlat.length).toBeGreaterThan(0);
    expect(normalizedProducts.some((name) => name.includes(","))).toBe(false);
    expect(comparison.anomalies[0]).toContain("misattributes revenue");

    // The same product earns differently: the flat cell hides the bundle share.
    const flatLaundry = comparison.flat.find((row) => row.product === "Laundry Powder 1kg");
    const normalizedLaundry = comparison.normalized.find(
      (row) => row.product === "Laundry Powder 1kg",
    );
    expect(flatLaundry?.revenue).toBe("25600.00");
    expect(normalizedLaundry?.revenue).toBe("26240.00");
    expect(comparison.differences.some((line) => line.includes("revenue differs"))).toBe(true);
  });

  it("compares empty designs as equal and refuses unknown questions", async () => {
    const empty = structured<Comparison>(
      await withoutData.callTool({ name: "compare_designs", arguments: { question: "line_counts" } }),
    );
    expect(empty.flat[0]).toMatchObject({ flat_rows: 0, bundle_rows: 0 });
    expect(empty.normalized[0]).toMatchObject({ normalized_rows: 0 });

    const bad = await withData.callTool({
      name: "compare_designs",
      arguments: { question: "everything" },
    });
    expect(bad.isError).toBe(true);
  });
});

interface OrdersPage {
  orders: { order_no: string; sale_date: string; customer: string; lines: number; total: string }[];
  nextCursor: string | null;
  rowCount: number;
}

interface Summary {
  groupBy: string;
  columns: string[];
  rows: Record<string, string | number | null>[];
  rowCount: number;
  totals: { revenue: string; units: number; orders: number };
}

interface CreatedOrder {
  order_no: string;
  sale_date: string;
  customer_email: string;
  total: string;
  items: { product_name: string; quantity: number; unit_price: string }[];
}

describe("list_orders", () => {
  it("pages through every order exactly once, newest first", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    let previousLastDate: string | undefined;

    do {
      const page = structured<OrdersPage>(
        await withData.callTool({
          name: "list_orders",
          arguments: { page_size: 25, ...(cursor ? { cursor } : {}) },
        }),
      );
      expect(page.rowCount).toBe(page.orders.length);
      expect(page.rowCount).toBeLessThanOrEqual(25);

      // Newest first inside the page, and never newer across a page boundary.
      for (let index = 1; index < page.orders.length; index++) {
        expect(page.orders[index - 1].sale_date >= page.orders[index].sale_date).toBe(true);
      }
      if (previousLastDate !== undefined && page.orders.length > 0) {
        expect(previousLastDate >= page.orders[0].sale_date).toBe(true);
      }
      previousLastDate = page.orders[page.orders.length - 1]?.sale_date;

      seen.push(...page.orders.map((order) => order.order_no));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
      expect(pages).toBeLessThan(20); // a looping cursor must fail, not hang
    } while (cursor);

    // Every order of the golden data, once each: no gaps, no repeats.
    expect(seen).toHaveLength(140);
    expect(new Set(seen).size).toBe(140);
  }, 120_000);

  it("applies the date, customer and product filters", async () => {
    const november = structured<OrdersPage>(
      await withData.callTool({ name: "list_orders", arguments: { date_from: "2026-11-01", page_size: 25 } }),
    );
    expect(november.rowCount).toBeGreaterThan(0);
    expect(november.rowCount).toBeLessThan(140);
    for (const order of november.orders) expect(order.sale_date >= "2026-11-01").toBe(true);
    expect(november.orders.some((order) => order.order_no === "SO-1107")).toBe(true);

    const lahore = structured<OrdersPage>(
      await withData.callTool({ name: "list_orders", arguments: { customer: "Lahore", page_size: 25 } }),
    );
    expect(lahore.rowCount).toBeGreaterThan(0);
    for (const order of lahore.orders) expect(order.customer).toContain("Lahore");

    const laundry = structured<OrdersPage>(
      await withData.callTool({ name: "list_orders", arguments: { product: "Laundry Powder", page_size: 25 } }),
    );
    expect(laundry.rowCount).toBeGreaterThan(0);
    expect(laundry.rowCount).toBeLessThanOrEqual(140);

    const combined = structured<OrdersPage>(
      await withData.callTool({
        name: "list_orders",
        arguments: { date_from: "2026-11-01", customer: "Lahore" },
      }),
    );
    for (const order of combined.orders) {
      expect(order.sale_date >= "2026-11-01").toBe(true);
      expect(order.customer).toContain("Lahore");
    }

    const impossible = structured<OrdersPage>(
      await withData.callTool({ name: "list_orders", arguments: { date_from: "2030-01-01" } }),
    );
    expect(impossible.rowCount).toBe(0);
    expect(impossible.nextCursor).toBeNull();
  }, 60_000);

  it("returns an empty last page for a company with no orders", async () => {
    const page = structured<OrdersPage>(await withoutData.callTool({ name: "list_orders", arguments: {} }));
    expect(page.rowCount).toBe(0);
    expect(page.orders).toEqual([]);
    expect(page.nextCursor).toBeNull();
  });

  it("refuses a cursor it did not issue", async () => {
    for (const cursor of [
      "not-a-cursor",
      btoa("junk"),
      btoa(`2026-13-99|11111111-1111-1111-1111-111111111111`),
    ]) {
      const result = await withData.callTool({ name: "list_orders", arguments: { cursor } });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("INVALID_CURSOR");
    }
  });
});

describe("get_sales_summary", () => {
  it("groups by month with the golden totals", async () => {
    const summary = structured<Summary>(
      await withData.callTool({ name: "get_sales_summary", arguments: { group_by: "month" } }),
    );
    expect(summary.columns).toEqual(["month", "revenue", "orders", "units"]);
    expect(summary.rowCount).toBe(12);
    expect(summary.rows[0]).toMatchObject({ month: "2025-12" });
    expect(summary.totals.revenue).toBe("97730.00");
    expect(summary.totals.orders).toBe(140);
    expect(summary.totals.units).toBeGreaterThan(0);
  });

  it("groups by product and by customer", async () => {
    const byProduct = structured<Summary>(
      await withData.callTool({ name: "get_sales_summary", arguments: { group_by: "product" } }),
    );
    expect(byProduct.rowCount).toBe(9);
    expect(byProduct.rows[0]).toMatchObject({ product: "Laundry Powder 1kg", revenue: "26240.00" });

    const byCustomer = structured<Summary>(
      await withData.callTool({ name: "get_sales_summary", arguments: { group_by: "customer" } }),
    );
    expect(byCustomer.rowCount).toBe(11);
    const customerTotal = byCustomer.rows.reduce((sum, row) => sum + Number(row.revenue), 0);
    expect(customerTotal).toBeCloseTo(97730, 2);
  });

  it("bounds the period and agrees with the fixed monthly question", async () => {
    const january = structured<Summary>(
      await withData.callTool({
        name: "get_sales_summary",
        arguments: { group_by: "month", date_from: "2026-01-01", date_to: "2026-01-31" },
      }),
    );
    expect(january.rowCount).toBe(1);
    expect(january.rows[0].month).toBe("2026-01");

    const fixed = structured<Answer>(
      await withData.callTool({ name: "answer_business_question", arguments: { question: "monthly_revenue" } }),
    );
    const expected = fixed.rows.find((row) => row.month === "2026-01");
    expect(january.totals.revenue).toBe(expected?.revenue);
  });

  it("returns zero totals for a company with no data", async () => {
    const summary = structured<Summary>(
      await withoutData.callTool({ name: "get_sales_summary", arguments: { group_by: "product" } }),
    );
    expect(summary.rowCount).toBe(0);
    expect(summary.totals).toEqual({ revenue: "0.00", units: 0, orders: 0 });
  });

  it("refuses a grouping that is not one of the three names", async () => {
    const result = await withData.callTool({ name: "get_sales_summary", arguments: { group_by: "week" } });
    expect(result.isError).toBe(true);
  });
});

describe("create_order", () => {
  let seller: TestIdentity;
  let sellerClient: Client;
  let other: TestIdentity;
  let otherClient: Client;
  const sellerEmail = "write-customer@example.test";

  beforeAll(async () => {
    // Two companies with their own minimal catalogs, so nothing here touches
    // the golden 140-order fixture above.
    seller = await createTestIdentity();
    sellerClient = await connectAs(seller, "step-06-seller");
    other = await createTestIdentity();
    otherClient = await connectAs(other, "step-06-other");

    await withOwnerTenant(seller.orgId, async (client) => {
      const category = await client.query(
        "INSERT INTO categories (org_id, category_name) VALUES ($1, $2) RETURNING category_id",
        [seller.orgId, "Write Tools"],
      );
      await client.query(
        "INSERT INTO customers (org_id, customer_name, customer_email, customer_city) VALUES ($1, $2, $3, $4)",
        [seller.orgId, "Write Customer", sellerEmail, "Test City"],
      );
      for (const [name, price] of [
        ["Write Widget", "25.50"],
        ["Write Gadget", "5.00"],
      ] as const) {
        await client.query(
          "INSERT INTO products (org_id, product_name, category_id, unit_price) VALUES ($1, $2, $3, $4)",
          [seller.orgId, name, category.rows[0].category_id, price],
        );
      }
    });

    await withOwnerTenant(other.orgId, async (client) => {
      const category = await client.query(
        "INSERT INTO categories (org_id, category_name) VALUES ($1, $2) RETURNING category_id",
        [other.orgId, "Rival Catalog"],
      );
      await client.query(
        "INSERT INTO products (org_id, product_name, category_id, unit_price) VALUES ($1, $2, $3, $4)",
        [other.orgId, "Rival Secret Product", category.rows[0].category_id, "99.99"],
      );
    });
  }, 60_000);

  afterAll(async () => {
    await sellerClient?.close().catch(() => {});
    await otherClient?.close().catch(() => {});
    for (const orgId of [seller?.orgId, other?.orgId]) {
      if (!orgId) continue;
      // Cleanup is fixture work, so it runs as the owner: the connector holds
      // no DELETE grant on any table.
      await withOwnerTenant(orgId, async (client) => {
        for (const table of ["order_items", "orders", "products", "customers", "categories"]) {
          await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
        }
      });
    }
  }, 60_000);

  it("creates the order and its lines in one transaction, copying the catalog price", async () => {
    const result = await sellerClient.callTool({
      name: "create_order",
      arguments: {
        customer_email: sellerEmail,
        items: [
          { product_name: "Write Widget", quantity: 2 },
          { product_name: "Write Gadget", quantity: 3 },
        ],
      },
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    const created = structured<CreatedOrder>(result);

    expect(created.order_no).toMatch(/^SO-\d{4,}$/);
    expect(created.sale_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(created.customer_email).toBe(sellerEmail);
    expect(created.items).toEqual([
      { product_name: "Write Widget", quantity: 2, unit_price: "25.50" },
      { product_name: "Write Gadget", quantity: 3, unit_price: "5.00" },
    ]);
    expect(created.total).toBe((2 * 25.5 + 3 * 5).toFixed(2));

    // The stored line holds the catalog price the tool read, not a price from
    // the caller: nothing in the input could have set one.
    const lines = await withTenant(env, seller.orgId, async (client) => {
      const { rows } = await client.query(
        `SELECT i.unit_price::text AS unit_price, p.unit_price::text AS catalog_price
           FROM order_items AS i
           JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
           JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
          WHERE o.org_id = $1 AND o.order_no = $2`,
        [seller.orgId, created.order_no],
      );
      return rows as { unit_price: string; catalog_price: string }[];
    });
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line.unit_price).toBe(line.catalog_price);

    // And the new order shows up in this company's own page of orders.
    const page = structured<OrdersPage>(await sellerClient.callTool({ name: "list_orders", arguments: {} }));
    expect(page.orders.map((order) => order.order_no)).toContain(created.order_no);
  }, 60_000);

  it("never accepts a price or SQL from the caller", async () => {
    const result = await sellerClient.callTool({
      name: "create_order",
      arguments: {
        customer_email: sellerEmail,
        items: [{ product_name: "Write Widget", quantity: 1 }],
        unit_price: "0.01", // injected: either rejected outright or stripped
        sql: "DELETE FROM orders",
      },
    });
    if (!result.isError) {
      const created = structured<CreatedOrder>(result);
      expect(created.items[0].unit_price).toBe("25.50");
    }
    // Whatever happened, no line in this company may deviate from its
    // catalog price — an injected price would show up here.
    const [drift] = await withTenant(env, seller.orgId, async (client) => {
      const { rows } = await client.query(
        `SELECT COUNT(*)::int AS drift
           FROM order_items AS i
           JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
          WHERE i.org_id = $1 AND i.unit_price IS DISTINCT FROM p.unit_price`,
        [seller.orgId],
      );
      return rows as { drift: number }[];
    });
    expect(drift.drift).toBe(0);
  });

  it("says CUSTOMER_NOT_FOUND without creating anything", async () => {
    const before = structured<OrdersPage>(await sellerClient.callTool({ name: "list_orders", arguments: {} }));
    const result = await sellerClient.callTool({
      name: "create_order",
      arguments: { customer_email: "nobody@example.test", items: [{ product_name: "Write Widget", quantity: 1 }] },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("CUSTOMER_NOT_FOUND");

    const after = structured<OrdersPage>(await sellerClient.callTool({ name: "list_orders", arguments: {} }));
    expect(after.rowCount).toBe(before.rowCount);
  });

  it("gives the identical not-found answer for a missing and a foreign product", async () => {
    const missing = await sellerClient.callTool({
      name: "create_order",
      arguments: {
        customer_email: sellerEmail,
        items: [{ product_name: "No Such Product Ever", quantity: 1 }],
      },
    });
    const rival = await sellerClient.callTool({
      name: "create_order",
      arguments: {
        customer_email: sellerEmail,
        items: [{ product_name: "Rival Secret Product", quantity: 1 }],
      },
    });
    expect(missing.isError).toBe(true);
    expect(rival.isError).toBe(true);
    // Another company's product must be indistinguishable from one that does
    // not exist: a different message would confirm the foreign row's existence.
    expect(textOf(rival)).toBe(textOf(missing));
    expect(textOf(rival)).toContain("PRODUCT_NOT_FOUND");
  });

  it("refuses a repeated product on the same order", async () => {
    const result = await sellerClient.callTool({
      name: "create_order",
      arguments: {
        customer_email: sellerEmail,
        items: [
          { product_name: "Write Widget", quantity: 1 },
          { product_name: "Write Widget", quantity: 2 },
        ],
      },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("DUPLICATE_ITEM");
  });

  it("rejects inputs that fail validation before any database work", async () => {
    const badInputs: Record<string, unknown>[] = [
      { customer_email: sellerEmail, items: [] },
      { customer_email: sellerEmail, items: [{ product_name: "Write Widget", quantity: 0 }] },
      { customer_email: sellerEmail, items: [{ quantity: 1 }] },
      { customer_email: sellerEmail, sale_date: "2026-02-30", items: [{ product_name: "Write Widget", quantity: 1 }] },
      { customer_email: "not-an-email", items: [{ product_name: "Write Widget", quantity: 1 }] },
    ];
    for (const arguments_ of badInputs) {
      const result = await sellerClient.callTool({ name: "create_order", arguments: arguments_ });
      expect(result.isError, `input ${JSON.stringify(arguments_)} must be rejected`).toBe(true);
    }
  });

  it("rolls the whole order back when a line fails", async () => {
    const orderNo = `ROLLBACK-${randomUUID()}`;
    // The order header inserts cleanly; the line then violates its CHECK
    // (quantity > 0), and withTenant must take the header down with it.
    await expect(
      withTenant(env, seller.orgId, async (client) => {
        await client.query(
          "INSERT INTO orders (org_id, order_no, sale_date, customer_email) VALUES ($1, $2, DATE '2026-06-01', $3)",
          [seller.orgId, orderNo, sellerEmail],
        );
        await client.query(
          `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
           SELECT $1, order_id, product_id, 0, unit_price FROM orders WHERE org_id = $1 AND order_no = $2`,
          [seller.orgId, orderNo],
        );
      }),
    ).rejects.toThrow();

    const [remaining] = await withTenant(env, seller.orgId, async (client) => {
      const { rows } = await client.query(
        "SELECT count(*)::int AS count FROM orders WHERE org_id = $1 AND order_no = $2",
        [seller.orgId, orderNo],
      );
      return rows as { count: number }[];
    });
    expect(remaining.count).toBe(0); // no half-written order survived
  });
});
