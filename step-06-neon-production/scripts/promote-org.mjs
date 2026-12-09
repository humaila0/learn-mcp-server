#!/usr/bin/env node
/**
 * Safely copies one organization's business data from the development branch
 * (step-06-dev) to the production branch (step-06).
 *
 * Source: SOURCE_DATABASE_URL env var, or DATABASE_URL from .dev.vars (step-06-dev).
 * Target: TARGET_DATABASE_URL env var (must be a different Neon endpoint).
 *
 * Usage:
 *   # Preflight / dry-run (default, reads counts without writing):
 *   $env:TARGET_DATABASE_URL = "<step-06-owner-url>"
 *   npm run db:promote -- <org-id>
 *
 *   # Apply in one transaction (idempotent via ON CONFLICT DO NOTHING):
 *   npm run db:promote -- <org-id> --apply
 *
 * Safety:
 *   - Refuses 'demo-org', empty, or >64-char org IDs.
 *   - Refuses if source and target point to the same database host.
 *   - Never touches 'demo-org' rows; FORCE RLS scopes both read and write
 *     transactions via set_config('app.tenant_id', $1, true).
 *   - Runs all target inserts in one transaction with ON CONFLICT DO NOTHING.
 *   - Never prints connection strings, passwords, or secrets.
 */
import pg from "pg";
import { loadDevVar, safeMessage } from "./lib.mjs";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const orgId = (args.find((a) => !a.startsWith("-")) ?? process.env.ORG_ID ?? "").trim();

if (!orgId) {
  console.error("Usage: npm run db:promote -- <your-org-id> [--apply]");
  process.exit(1);
}
if (orgId === "demo-org") {
  console.error("Refusing to promote 'demo-org' — only customer organizations may be promoted.");
  process.exit(1);
}
if (orgId.length > 64) {
  console.error("Org id must be 64 characters or fewer.");
  process.exit(1);
}

const sourceUrl = (process.env.SOURCE_DATABASE_URL ?? loadDevVar("DATABASE_URL") ?? "").trim();
const targetUrl = (process.env.TARGET_DATABASE_URL ?? "").trim();

if (!sourceUrl) {
  console.error("Source URL is missing (set SOURCE_DATABASE_URL or DATABASE_URL in .dev.vars).");
  process.exit(1);
}
if (!targetUrl) {
  console.error("TARGET_DATABASE_URL is not set. Export the target step-06 owner URL and retry.");
  process.exit(1);
}

const sourceHost = new URL(sourceUrl).hostname;
const targetHost = new URL(targetUrl).hostname;
if (sourceHost === targetHost) {
  console.error(`Refusing to promote: source and target share host '${sourceHost}'.`);
  process.exit(1);
}

const TABLES = [
  ["categories", "category_id, category_name"],
  ["customers", "customer_id, customer_name, customer_email, customer_city"],
  ["products", "product_id, product_name, category_id, unit_price"],
  ["orders", "order_id, order_no, sale_date, customer_email"],
  ["order_items", "order_id, product_id, quantity, unit_price"],
];

const source = new pg.Client({ connectionString: sourceUrl, connectionTimeoutMillis: 10_000 });
const target = new pg.Client({ connectionString: targetUrl, connectionTimeoutMillis: 10_000 });
source.on("error", (err) => console.error(`[promote:source] ${safeMessage(err)}`));
target.on("error", (err) => console.error(`[promote:target] ${safeMessage(err)}`));

async function readCounts(client, tid) {
  const counts = {};
  for (const [table] of TABLES) {
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`,
      [tid],
    );
    counts[table] = rows[0].n;
  }
  return counts;
}

try {
  await source.connect();
  await source.query("BEGIN READ ONLY");
  await source.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const sourceRows = new Map();
  const sourceCounts = {};
  for (const [table, columns] of TABLES) {
    const { rows } = await source.query(
      `SELECT ${columns} FROM ${table} WHERE org_id = $1`,
      [orgId],
    );
    sourceRows.set(table, rows);
    sourceCounts[table] = rows.length;
  }
  await source.query("COMMIT");

  await target.connect();
  await target.query("BEGIN READ ONLY");
  await target.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const targetBefore = await readCounts(target, orgId);
  await target.query("COMMIT");

  console.log(`Preflight (${apply ? "APPLY" : "DRY-RUN"}) for org '${orgId}':`);
  console.log(`  Source host: ${sourceHost}`);
  console.log(`  Target host: ${targetHost}`);
  for (const [table] of TABLES) {
    console.log(
      `  ${table.padEnd(14)} source=${sourceCounts[table]}  target_before=${targetBefore[table]}`,
    );
  }

  if (!apply) {
    console.log("Dry-run complete. No rows were written. Re-run with --apply to promote.");
  } else {
    await target.query("BEGIN");
    await target.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    for (const [table, columns] of TABLES) {
      const columnNames = columns.split(", ");
      for (const row of sourceRows.get(table) ?? []) {
        const values = [orgId, ...columnNames.map((column) => row[column])];
        const placeholders = values.map((_, index) => `$${index + 1}`).join(", ");
        await target.query(
          `INSERT INTO ${table} (org_id, ${columns}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
          values,
        );
      }
    }
    const targetAfter = await readCounts(target, orgId);
    await target.query("COMMIT");

    console.log(`Promoted org '${orgId}' to '${targetHost}':`);
    for (const [table] of TABLES) {
      console.log(
        `  ${table.padEnd(14)} before=${targetBefore[table]}  after=${targetAfter[table]}`,
      );
    }
  }
} catch (err) {
  await source.query("ROLLBACK").catch(() => {});
  await target.query("ROLLBACK").catch(() => {});
  console.error(`Promote failed, nothing was written: ${safeMessage(err)}`);
  process.exitCode = 1;
} finally {
  await source.end().catch(() => {});
  await target.end().catch(() => {});
}
