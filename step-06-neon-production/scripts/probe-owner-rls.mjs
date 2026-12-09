// One-off design probe (not part of the step): how the connector role behaves
// under the RLS policies, and why the owner bypasses them. Prints outcomes only.
import { readFileSync } from "node:fs";
import { Client } from "pg";

const vars = readFileSync(new URL("../.dev.vars", import.meta.url), "utf8");
const ownerUrl = vars.match(/^DATABASE_URL=(.+)$/m)?.[1]?.trim();
const connectorUrl = vars.match(/^CONNECTOR_DATABASE_URL=(.+)$/m)?.[1]?.trim();
if (!connectorUrl) {
  console.log("outcome: no CONNECTOR_DATABASE_URL in .dev.vars");
  process.exit(0);
}

async function connect(url) {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
  await client.connect();
  return client;
}

const tenantA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const tenantB = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

// 1. Why the owner bypasses: role attributes and the table owner.
if (ownerUrl) {
  const owner = await connect(ownerUrl);
  try {
    const me = await owner.query(
      "SELECT current_user AS role, rolsuper AS superuser, rolbypassrls AS bypassrls FROM pg_roles WHERE rolname = current_user",
    );
    const tables = await owner.query(
      "SELECT DISTINCT tableowner FROM pg_tables WHERE tablename IN ('orders','customers')",
    );
    console.log(`owner: ${JSON.stringify(me.rows[0])} tableowner=${JSON.stringify(tables.rows)}`);
  } finally {
    await owner.end().catch(() => {});
  }
}

const c = await connect(connectorUrl);
try {
  // 2. Read with no tenant bound (fail closed = empty, not error?).
  await c.query("BEGIN");
  try {
    await c.query("SELECT set_config('app.tenant_id', '', true)");
  } catch {}
  await c.query("ROLLBACK");
  try {
    const { rows } = await c.query("SELECT count(*)::int AS n FROM orders");
    console.log(`connector unqualified read: ${rows[0].n} row(s)`);
  } catch (err) {
    console.log(`connector unqualified read: failed code=${err.code ?? "?"}`);
  }

  // 3. Foreign insert into orders (WITH CHECK must refuse).
  await c.query("BEGIN");
  try {
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
    await c.query(
      "INSERT INTO orders (org_id, order_no, sale_date, customer_email) VALUES ($1, $2, DATE '2026-01-01', $3)",
      [tenantB, "SO-999901", "probe@example.test"],
    );
    console.log("connector foreign insert orders: ALLOWED (unexpected)");
  } catch (err) {
    console.log(`connector foreign insert orders: BLOCKED code=${err.code ?? "?"}`);
  }
  await c.query("ROLLBACK");

  // 4. Own insert into orders (must succeed; rolled back below).
  await c.query("BEGIN");
  try {
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
    await c.query(
      "INSERT INTO orders (org_id, order_no, sale_date, customer_email) VALUES ($1, $2, DATE '2026-01-01', $3)",
      [tenantA, "SO-999902", "probe@example.test"],
    );
    console.log("connector own insert orders: INSERTED (then rolled back)");
  } catch (err) {
    console.log(`connector own insert orders: failed code=${err.code ?? "?"} ${err.message?.slice(0, 80)}`);
  }
  await c.query("ROLLBACK");

  // 5. INSERT on a table the connector was not granted (least privilege).
  try {
    await c.query(
      "INSERT INTO customers (org_id, customer_name, customer_email, customer_city) VALUES ($1, $2, $3, $4)",
      [tenantA, "Probe", "probe@example.test", "City"],
    );
    console.log("connector insert customers: ALLOWED (unexpected)");
  } catch (err) {
    console.log(`connector insert customers: BLOCKED code=${err.code ?? "?"}`);
  }

  // 6. SELECT privilege on pg_policies (needed by residue checks).
  try {
    const { rows } = await c.query(
      "SELECT count(*)::int AS n FROM pg_policies WHERE tablename = 'orders'",
    );
    console.log(`connector pg_policies readable: ${rows[0].n} order polic(ies)`);
  } catch (err) {
    console.log(`connector pg_policies: failed code=${err.code ?? "?"}`);
  }
} finally {
  await c.end().catch(() => {});
}
