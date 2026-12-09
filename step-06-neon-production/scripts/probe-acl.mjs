// One-off: does the connector hold INSERT on customers at all, and does an ACL
// check or the RLS check fire first? Prints outcomes only.
import { readFileSync } from "node:fs";
import { Client } from "pg";

const vars = readFileSync(new URL("../.dev.vars", import.meta.url), "utf8");
const connectorUrl = vars.match(/^CONNECTOR_DATABASE_URL=(.+)$/m)?.[1]?.trim();
const client = new Client({ connectionString: connectorUrl, connectionTimeoutMillis: 10_000 });
await client.connect();
try {
  // Tenant equals the row's org: WITH CHECK passes, so only ACL/FK can refuse.
  const org = "cccccccc-cccc-cccc-cccc-cccccccccccc";
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
  try {
    await client.query(
      "INSERT INTO customers (org_id, customer_name, customer_email, customer_city) VALUES ($1, $2, $3, $4)",
      [org, "Probe", "probe-acl@example.test", "City"],
    );
    console.log("acl probe: INSERT succeeded -> connector holds INSERT on customers");
  } catch (err) {
    console.log(`acl probe: failed code=${err.code ?? "?"} ${String(err.message).slice(0, 90)}`);
  }
  await client.query("ROLLBACK");

  // Table privileges as seen by the connector itself.
  const { rows } = await client.query(
    `SELECT c.relname,
            has_table_privilege(current_user, c.oid, 'SELECT') AS sel,
            has_table_privilege(current_user, c.oid, 'INSERT') AS ins,
            has_table_privilege(current_user, c.oid, 'DELETE') AS del
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
      ORDER BY c.relname`,
  );
  console.log(`connector privileges: ${JSON.stringify(rows)}`);
} finally {
  await client.end().catch(() => {});
}
