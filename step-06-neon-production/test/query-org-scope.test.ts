import salesSource from "../src/db/sales.ts?raw";
import toolsSource from "../src/tools.ts?raw";
import { describe, expect, it } from "vitest";

/**
 * The static query checker: row-level security is the runtime half of the
 * tenant story, but a statement that never mentions org_id can still be
 * written — and if it is ever paired with a mis-configured connection it
 * would read every company's rows. No test can prove that combination wrong
 * from the outside, so this test reads the source instead: every SQL string
 * literal in the query layer that touches a business table must carry
 * org_id.
 *
 * Only backtick and double-quoted literals are scanned. Single-quoted
 * strings are skipped on purpose: the file's comments use apostrophes, and
 * a comment is not a query. Table access means FROM/JOIN/INTO/UPDATE of one
 * of the five final tables (schema-qualified or not).
 */

const BUSINESS_TABLES = ["customers", "categories", "products", "orders", "order_items"];

const TABLE_ACCESS = new RegExp(
  `\\b(?:FROM|JOIN|INTO|UPDATE)\\s+(?:public\\.)?(?:${BUSINESS_TABLES.join("|")})\\b`,
  "i",
);

const ORG_SCOPED = /\borg_id\b/;

/** Literals that read or write a business table without mentioning org_id. */
function findUnscopedQueries(source: string): string[] {
  const findings: string[] = [];
  const literals = [...source.matchAll(/`([^`]*)`/g), ...source.matchAll(/"([^"\n]*)"/g)];
  for (const match of literals) {
    const literal = match[1];
    if (!TABLE_ACCESS.test(literal)) continue;
    if (ORG_SCOPED.test(literal)) continue;
    findings.push(literal.trim().replace(/\s+/g, " ").slice(0, 160));
  }
  return findings;
}

describe("static query scope checker", () => {
  it("flags a query that reads a business table without org_id", () => {
    const planted = "const SQL = `SELECT product_name FROM products WHERE product_name = $1`;";
    const findings = findUnscopedQueries(planted);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("FROM products");
  });

  it("flags a join that forgets the company, and an insert without it", () => {
    expect(
      findUnscopedQueries(
        'const SQL = "SELECT * FROM orders JOIN order_items ON order_items.order_id = orders.order_id";',
      ),
    ).toHaveLength(1);
    expect(
      findUnscopedQueries("const SQL = `INSERT INTO orders (order_no, sale_date) VALUES ($1, $2)`;"),
    ).toHaveLength(1);
  });

  it("passes a scoped query and ignores everything that is not SQL", () => {
    expect(
      findUnscopedQueries("const SQL = `SELECT * FROM orders WHERE org_id = $1 AND sale_date > $2`;"),
    ).toEqual([]);
    // A table name in a sentence, without FROM/JOIN/INTO, is not a query.
    expect(findUnscopedQueries('"List the orders for this company in the table below."')).toEqual([]);
    // information_schema queries do not touch the business tables directly.
    expect(
      findUnscopedQueries(
        "const SQL = `SELECT column_name FROM information_schema.columns WHERE table_name = 'orders'`;",
      ),
    ).toEqual([]);
  });

  it("finds no unscoped business query in the real query layer", () => {
    expect(findUnscopedQueries(salesSource)).toEqual([]);
  });

  it("finds no business query in the tool layer at all", () => {
    // Tools hold prompts and schemas, never SQL; if SQL ever appears there
    // without org_id, this fails, and if it appears with org_id the first
    // check still holds for the query layer where statements belong.
    expect(findUnscopedQueries(toolsSource)).toEqual([]);
  });
});
