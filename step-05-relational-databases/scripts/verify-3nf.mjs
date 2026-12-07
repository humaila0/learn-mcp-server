#!/usr/bin/env node
/**
 * Proves the normalized design on the live step-05-dev branch.
 *
 * Two halves, both harmless to the data:
 *   1. counts — every table of the walkthrough, from the flat spreadsheet to
 *      the five final tables, checked against the numbers NOTES.md claims;
 *   2. constraint proofs — each violation the design promises to refuse is
 *      attempted inside a transaction that is ALWAYS rolled back, so the
 *      attempt is real and the data is untouched.
 *
 * Usage:  npm run db:verify
 */
import pg from "pg";
import { requireDatabaseUrl, safeMessage } from "./lib.mjs";

const url = requireDatabaseUrl();
const client = new pg.Client({
  connectionString: url,
  connectionTimeoutMillis: 10_000, // a dead endpoint must not hang the verify
});
client.on("error", (err) => console.error(`[verify] connection error: ${safeMessage(err)}`));

/**
 * Runs statements in one transaction and reports whether the LAST one was
 * refused by a constraint. Every path rolls back: a refused statement leaves
 * nothing behind either way.
 */
async function expectRefusal(title, statements) {
  await client.query("BEGIN");
  try {
    for (const sql of statements) await client.query(sql);
    await client.query("ROLLBACK");
    console.log(`FAIL  ${title}: the database ACCEPTED it`);
    return false;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    const firstLine = (err instanceof Error ? err.message : String(err)).split("\n")[0];
    console.log(`ok    ${title}`);
    console.log(`      refused: ${firstLine}`);
    return true;
  }
}

try {
  await client.connect();

  // ---- 1. counts -----------------------------------------------------------
  // Staging tables are counted as they are; the final tables are counted for
  // the demo company only, so a personal db:seed run cannot make this fail.
  console.log("=== Row counts on step-05-dev ===");
  const counted = [
    ["staging.flat_sales", null, 142, "raw spreadsheet (stage 3)"],
    ["staging.flat_sales_1nf", null, 147, "after 1NF: bundles split, 142 + 5"],
    ["staging.orders_2nf", null, 140, "after 2NF: one row per order"],
    ["staging.products_2nf", null, 9, "after 2NF: one row per product"],
    ["staging.order_items_2nf", null, 147, "after 2NF: only whole-key facts"],
    ["customers", "demo-org", 11, "final: 10 dictionary + Gilgit Traders"],
    ["categories", "demo-org", 4, "final: Beverages, Snacks, Household, Personal Care"],
    ["products", "demo-org", 9, "final"],
    ["orders", "demo-org", 140, "final"],
    ["order_items", "demo-org", 147, "final, unit_price copied on purpose"],
  ];
  let countOk = true;
  for (const [table, org, expected, note] of counted) {
    const { rows } = org
      ? await client.query(`SELECT count(*) AS n FROM ${table} WHERE org_id = $1`, [org])
      : await client.query(`SELECT count(*) AS n FROM ${table}`);
    const n = Number(rows[0].n);
    const match = n === expected;
    if (!match) countOk = false;
    console.log(
      `  ${match ? "ok  " : "FAIL"} ${table.padEnd(24)} ${String(n).padStart(4)}` +
        `  (expected ${expected})  ${note}`,
    );
  }

  // ---- 2. constraint proofs (all rolled back) ------------------------------
  console.log("\n=== Constraint proofs (each attempted, each rolled back) ===");
  let proofsOk = true;

  proofsOk =
    (await expectRefusal("NOT NULL: an order with no date", [
      "INSERT INTO orders (org_id, order_no, sale_date, customer_email) " +
        "VALUES ('demo-org', 'SO-BOGUS', NULL, 'orders@karachifoods.pk')",
    ])) && proofsOk;

  proofsOk =
    (await expectRefusal("CHECK: a negative quantity", [
      "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) " +
        "SELECT 'demo-org', o.order_id, p.product_id, -3, p.unit_price " +
        "FROM orders o, products p " +
        "WHERE o.org_id = 'demo-org' AND p.org_id = 'demo-org' LIMIT 1",
    ])) && proofsOk;

  proofsOk =
    (await expectRefusal("CHECK: an email with no @", [
      "INSERT INTO customers (org_id, customer_name, customer_email, customer_city) " +
        "VALUES ('demo-org', 'No At Sign', 'broken-address', 'Nowhere')",
    ])) && proofsOk;

  proofsOk =
    (await expectRefusal("UNIQUE: the same product twice for one company", [
      "INSERT INTO products (org_id, product_name, category_id, unit_price) " +
        "SELECT 'demo-org', product_name, category_id, unit_price FROM products " +
        "WHERE org_id = 'demo-org' LIMIT 1",
    ])) && proofsOk;

  proofsOk =
    (await expectRefusal("CHECK: an org id that is blank", [
      "INSERT INTO categories (org_id, category_name) VALUES ('', 'Ghost Category')",
    ])) && proofsOk;

  // The cross-company proof: inside one transaction, create a second company
  // with one product, then try to hang a demo-org order line on it. The line
  // carries org_id = 'demo-org', so the composite key (org_id, product_id)
  // must not find the foreign product — the insert is refused, proving the
  // company travels inside the key itself. The setup rolls back with it.
  proofsOk =
    (await expectRefusal(
      "cross-org key: a demo-org line pointing at another company's product",
      [
        "INSERT INTO categories (org_id, category_name) VALUES ('other-org', 'Beverages')",
        "INSERT INTO products (org_id, product_name, category_id, unit_price) " +
          "SELECT 'other-org', 'Foreign Widget', category_id, 99.00 " +
          "FROM categories WHERE org_id = 'other-org' LIMIT 1",
        "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) " +
          "SELECT 'demo-org', o.order_id, p.product_id, 1, p.unit_price " +
          "FROM orders o JOIN products p ON p.org_id = 'other-org' " +
          "WHERE o.org_id = 'demo-org' LIMIT 1",
      ],
    )) && proofsOk;

  // ---- 3. the deliberate copy stays honest --------------------------------
  console.log("\n=== Deliberate copy check (order_items.unit_price) ===");
  const { rows: drift } = await client.query(
    "SELECT count(*) AS n FROM order_items i " +
      "JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id " +
      "WHERE i.org_id = 'demo-org' AND i.unit_price <> p.unit_price",
  );
  console.log(
    `  lines whose charged price differs from today's catalog: ${drift[0].n} ` +
      "(0 in the seed; a catalog change would raise this and leave history alone)",
  );

  if (!countOk || !proofsOk) {
    console.error("\nVerification FAILED — see FAIL lines above.");
    process.exitCode = 1;
  } else {
    console.log("\nVerification passed: every count matched, every violation refused.");
  }
} catch (err) {
  console.error(`Verify failed: ${safeMessage(err)}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
