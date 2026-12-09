#!/usr/bin/env node
/**
 * Shows the three anomalies of the flat spreadsheet against staging.flat_sales,
 * with the queries and their evidence printed as they run.
 *
 * Every demo runs inside a transaction that is always rolled back, so the
 * seeded data is left exactly as the migration left it — the normalization
 * stage still needs it intact. This is the shape of the anomaly walkthrough
 * that ends up quoted in NOTES.md.
 */
import pg from "pg";
import { requireDatabaseUrl, safeMessage } from "./lib.mjs";

const url = requireDatabaseUrl();
const client = new pg.Client({
  connectionString: url,
  connectionTimeoutMillis: 10_000, // a dead endpoint must not hang the demo
});
client.on("error", (err) => console.error(`[anomalies] connection error: ${safeMessage(err)}`));

async function demo(title, steps) {
  console.log(`\n=== ${title} ===`);
  await client.query("BEGIN");
  try {
    for (const { note, sql } of steps) {
      console.log(`\n-- ${note}`);
      console.log(sql.trim());
      const result = await client.query(sql);
      if (result.command === "SELECT") console.table(result.rows);
      else console.log(`(${result.command} ${result.rowCount} row(s))`);
    }
    await client.query("ROLLBACK");
    console.log("(rolled back — flat_sales unchanged)");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

try {
  await client.connect();

  const before = await client.query("SELECT count(*) AS rows FROM staging.flat_sales");
  console.log(`flat_sales rows before the demos: ${before.rows[0].rows}`);

  await demo("Update anomaly: one customer, two cities", [
    {
      note: "Someone 'fixes' Lahore Grocers' city on the year's second half only:",
      sql: `UPDATE staging.flat_sales
SET customer_city = 'Sheikhupura'
WHERE customer_name = 'Lahore Grocers' AND sale_date >= '2026-06-01'`,
    },
    {
      note: "The same customer now answers to two different cities — which row is right?",
      sql: `SELECT customer_city, count(*) AS rows
FROM staging.flat_sales
WHERE customer_name = 'Lahore Grocers'
GROUP BY customer_city
ORDER BY customer_city`,
    },
  ]);

  await demo("Insert anomaly: a customer with no order has no home", [
    {
      note: "The only way to record a customer who has not bought yet is a row of blanks:",
      sql: `INSERT INTO staging.flat_sales (order_no, customer_name, customer_email, customer_city)
VALUES ('SO-9001', 'New Town Retail', 'hello@newtown.pk', 'Gujrat')`,
    },
    {
      note: "One row, most of it NULL — and a fake order would count a sale that never happened:",
      sql: `SELECT * FROM staging.flat_sales WHERE customer_name = 'New Town Retail'`,
    },
  ]);

  await demo("Delete anomaly: one delete erases a customer", [
    {
      note: "Gilgit Traders has exactly one order line. Delete it:",
      sql: `DELETE FROM staging.flat_sales WHERE customer_name = 'Gilgit Traders'`,
    },
    {
      note: "Their name, email and city exist nowhere in the database now:",
      sql: `SELECT count(*) AS remaining_rows
FROM staging.flat_sales
WHERE customer_name = 'Gilgit Traders'`,
    },
  ]);

  const after = await client.query("SELECT count(*) AS rows FROM staging.flat_sales");
  console.log(
    `\nflat_sales rows after the demos: ${after.rows[0].rows} ` +
      "(unchanged: every demo rolled back)",
  );
} catch (err) {
  console.error(`Anomaly demo failed: ${safeMessage(err)}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
