#!/usr/bin/env node
/**
 * Copies the demo company's normalized sales data into your own organization.
 *
 * The migration seeds everything under the constant org id 'demo-org' so the
 * walkthrough is reproducible for every learner. This script makes a second
 * copy under a real organization id — your company — so you can query your
 * own rows, prove the composite keys keep two companies apart, and later
 * test tenant isolation without touching anyone else's data.
 *
 * Usage:
 *   npm run db:seed -- <your-org-id>     (or set ORG_ID=<your-org-id>)
 *
 * Find your org id after signing in once (D1 holds auth data):
 *   npx wrangler d1 execute learn-mcp-step-06-auth \
 *     --command "SELECT id, name FROM organization"
 *
 * How the copy works: every primary key is (org_id, <id>), so the SAME
 * UUIDs may exist under a second company without colliding — that is
 * exactly why the keys were built that way (book lesson 19.4). The copy
 * therefore rewrites only org_id and keeps every id, which also keeps the
 * composite foreign keys pointing at the copied parents.
 *
 * Safety:
 *   - refuses 'demo-org', empty or over-long ids;
 *   - copies with ON CONFLICT DO NOTHING, so re-running never duplicates;
 *   - runs in one transaction: all five tables or none;
 *   - prints row counts only — never the connection string.
 */
import pg from "pg";
import { requireDatabaseUrl, safeMessage } from "./lib.mjs";

const orgId = (process.argv[2] ?? process.env.ORG_ID ?? "").trim();

if (!orgId) {
  console.error("Usage: npm run db:seed -- <your-org-id>");
  console.error("   or: ORG_ID=<your-org-id> npm run db:seed");
  console.error("Find your org id with: npx wrangler d1 execute learn-mcp-step-06-auth \\");
  console.error('  --command "SELECT id, name FROM organization"');
  process.exit(1);
}
if (orgId === "demo-org") {
  console.error("Refusing to seed into 'demo-org' — that is the demo company itself.");
  process.exit(1);
}
if (orgId.length > 64) {
  console.error("Org id must be 64 characters or fewer.");
  process.exit(1);
}

const url = requireDatabaseUrl();
const client = new pg.Client({
  connectionString: url,
  connectionTimeoutMillis: 10_000, // a dead endpoint must not hang the seed
});
client.on("error", (err) => console.error(`[seed] connection error: ${safeMessage(err)}`));

// Foreign-key order: a parent must exist before its children point at it.
// Explicit column lists: each row keeps its UUIDs and swaps only org_id.
const copies = [
  ["categories", "category_id, category_name"],
  ["customers", "customer_id, customer_name, customer_email, customer_city"],
  ["products", "product_id, product_name, category_id, unit_price"],
  ["orders", "order_id, order_no, sale_date, customer_email"],
  ["order_items", "order_id, product_id, quantity, unit_price"],
];

try {
  await client.connect();

  // FORCE RLS applies to the migration owner too. Read shared demo rows in a
  // demo-org transaction, then write their copies in the target tenant's
  // transaction; no transaction ever carries two companies.
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", ["demo-org"]);
  const demoRows = new Map();
  for (const [table, columns] of copies) {
    const { rows } = await client.query(
      `SELECT ${columns} FROM ${table} WHERE org_id = $1`,
      ["demo-org"],
    );
    demoRows.set(table, rows);
  }
  await client.query("COMMIT");

  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

  const counts = [];
  for (const [table, columns] of copies) {
    const columnNames = columns.split(", ");
    for (const row of demoRows.get(table) ?? []) {
      const values = [orgId, ...columnNames.map((column) => row[column])];
      const placeholders = values.map((_, index) => `$${index + 1}`).join(", ");
      await client.query(
        `INSERT INTO ${table} (org_id, ${columns}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
        values,
      );
    }
    const { rows } = await client.query(`SELECT count(*) AS n FROM ${table} WHERE org_id = $1`, [
      orgId,
    ]);
    counts.push([table, rows[0].n]);
  }

  await client.query("COMMIT");
  console.log(`Seeded organization '${orgId}' from the demo data:`);
  for (const [table, n] of counts) console.log(`  ${table.padEnd(14)} ${n} row(s)`);
  console.log("Re-running is safe: every copy uses ON CONFLICT DO NOTHING.");
} catch (err) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(`Seed failed, nothing was written: ${safeMessage(err)}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
