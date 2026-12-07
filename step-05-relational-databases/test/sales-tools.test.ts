import type { Client } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { query } from "../src/db/neon";
import { BUSINESS_QUESTIONS } from "../src/db/sales";
import { connectAs, connectClient, createTestIdentity, type TestIdentity } from "./helpers";

/**
 * These tests run the real tools against the real step-05-dev branch, because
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
  for (const [table, columns] of COPY_TABLES) {
    await query(
      env,
      `INSERT INTO ${table} (org_id, ${columns}) ` +
        `SELECT $1, ${columns} FROM ${table} WHERE org_id = 'demo-org' ` +
        "ON CONFLICT DO NOTHING",
      [fixture.orgId],
    );
  }
  withData = await connectAs(fixture, "step-05-fixture-client");
  withoutData = await connectClient("step-05-empty-client");
}, 60_000);

afterAll(async () => {
  await withData?.close().catch(() => {});
  await withoutData?.close().catch(() => {});
  if (fixture) {
    for (const [table] of [...COPY_TABLES].reverse()) {
      await query(env, `DELETE FROM ${table} WHERE org_id = $1`, [fixture.orgId]);
    }
  }
}, 60_000);

describe("tool surface", () => {
  it("advertises exactly the three sales tools and the company member tool", async () => {
    const client = await connectClient();
    try {
      const { tools } = await client.listTools();
      const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "answer_business_question",
        "compare_designs",
        "describe_schema",
        "list_company_members",
      ]);

      // Every tool is described, because the description is what the model reads.
      for (const tool of tools) {
        expect(tool.description?.length ?? 0).toBeGreaterThan(40);
        expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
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
    const [{ count }] = await query<{ count: number }>(
      env,
      "SELECT count(*)::int AS count FROM orders WHERE org_id = $1",
      [fixture.orgId],
    );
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
