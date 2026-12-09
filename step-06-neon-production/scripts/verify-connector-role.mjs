#!/usr/bin/env node
/**
 * Read-only checks for the Step 06 Worker connector role. Connect with the
 * migration owner so the catalog checks can inspect the role's effective
 * privileges without granting the Worker role extra access.
 */
import pg from "pg";
import { requireDatabaseUrl, safeMessage } from "./lib.mjs";

const roleName = "learn_mcp_step_06_connector";
const tables = [
  { name: "public.customers", insert: false },
  { name: "public.categories", insert: false },
  { name: "public.products", insert: false },
  { name: "public.orders", insert: true },
  { name: "public.order_items", insert: true },
  { name: "staging.flat_sales", insert: false },
  { name: "staging.flat_sales_1nf", insert: false },
  { name: "staging.orders_2nf", insert: false },
  { name: "staging.products_2nf", insert: false },
  { name: "staging.order_items_2nf", insert: false },
];
const tenantTables = ["customers", "categories", "products", "orders", "order_items"];

const client = new pg.Client({
  connectionString: requireDatabaseUrl(),
  connectionTimeoutMillis: 10_000,
});
client.on("error", (err) => console.error(`[verify-role] connection error: ${safeMessage(err)}`));

function assert(condition, message) {
  if (!condition) throw new Error(message);
  console.log(`ok  ${message}`);
}

try {
  await client.connect();

  const { rows: roleRows } = await client.query(
    `SELECT oid, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole,
            rolinherit, rolreplication, rolbypassrls
       FROM pg_roles
      WHERE rolname = $1`,
    [roleName],
  );
  const role = roleRows[0];
  assert(Boolean(role), `role ${roleName} exists`);
  assert(
    role.rolcanlogin &&
      !role.rolsuper &&
      !role.rolcreatedb &&
      !role.rolcreaterole &&
      !role.rolinherit &&
      !role.rolreplication &&
      !role.rolbypassrls,
    "role can log in, has no elevated attributes, and has NOBYPASSRLS",
  );

  const { rows: databaseRows } = await client.query(
    `SELECT has_database_privilege($1, current_database(), 'CONNECT') AS can_connect,
            has_database_privilege($1, current_database(), 'CREATE') AS can_create`,
    [roleName],
  );
  assert(
    databaseRows[0].can_connect && !databaseRows[0].can_create,
    "role can CONNECT to this database but cannot CREATE schemas in it",
  );

  const { rows: membershipRows } = await client.query(
    "SELECT count(*)::int AS count FROM pg_auth_members WHERE member = $1",
    [role.oid],
  );
  assert(membershipRows[0].count === 0, "role has no memberships that inherit extra authority");

  const { rows: ownerRows } = await client.query(
    `SELECT count(*)::int AS count
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'staging')
        AND c.relname IN (
          'customers', 'categories', 'products', 'orders', 'order_items',
          'flat_sales', 'flat_sales_1nf', 'orders_2nf', 'products_2nf', 'order_items_2nf'
        )
        AND c.relowner = $1`,
    [role.oid],
  );
  assert(ownerRows[0].count === 0, "role owns none of the sales tables");

  for (const schema of ["public", "staging"]) {
    const { rows } = await client.query(
      `SELECT has_schema_privilege($1, $2, 'USAGE') AS can_use,
              has_schema_privilege($1, $2, 'CREATE') AS can_create`,
      [roleName, schema],
    );
    assert(rows[0].can_use && !rows[0].can_create, `${schema} schema: USAGE only, no CREATE`);
  }

  for (const table of tables) {
    const { rows } = await client.query(
      `SELECT has_table_privilege($1, $2, 'SELECT') AS can_select,
              has_table_privilege($1, $2, 'INSERT') AS can_insert,
              has_table_privilege($1, $2, 'UPDATE') AS can_update,
              has_table_privilege($1, $2, 'DELETE') AS can_delete,
              has_table_privilege($1, $2, 'TRUNCATE') AS can_truncate,
              has_table_privilege($1, $2, 'REFERENCES') AS can_reference,
              has_table_privilege($1, $2, 'TRIGGER') AS can_trigger`,
      [roleName, table.name],
    );
    const privileges = rows[0];
    assert(
      privileges.can_select &&
        privileges.can_insert === table.insert &&
        !privileges.can_update &&
        !privileges.can_delete &&
        !privileges.can_truncate &&
        !privileges.can_reference &&
        !privileges.can_trigger,
      `${table.name}: SELECT${table.insert ? " and INSERT" : " only"}; no other table privileges`,
    );
  }

  const { rows: rlsRows } = await client.query(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
            p.polname, p.polcmd, p.polpermissive,
            (0::oid = ANY(p.polroles)) AS applies_to_public,
            pg_get_expr(p.polqual, p.polrelid) AS using_expression,
            pg_get_expr(p.polwithcheck, p.polrelid) AS check_expression
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_policy p
         ON p.polrelid = c.oid
        AND (0::oid = ANY(p.polroles) OR $1::oid = ANY(p.polroles))
      WHERE n.nspname = 'public'
        AND c.relname = ANY($2::text[])
      ORDER BY c.relname, p.polname`,
    [role.oid, tenantTables],
  );

  for (const tableName of tenantTables) {
    const tablePolicies = rlsRows.filter((row) => row.relname === tableName);
    const row = tablePolicies[0];
    const normalizeExpression = (expression) =>
      String(expression ?? "")
        .toLowerCase()
        .replace(/::text/g, "")
        .replace(/^\((.*)\)$/, "$1")
        .replace(/[\s"]+/g, "");
    const expectedExpression = "org_id=current_setting('app.tenant_id',true)";
    assert(
      Boolean(row?.relrowsecurity && row.relforcerowsecurity),
      `${tableName}: RLS enabled and forced`,
    );
    assert(
      tablePolicies.length === 1 &&
        row.polname === `tenant_isolation_${tableName}` &&
        row.polcmd === "*" &&
        row.polpermissive &&
        row.applies_to_public &&
        normalizeExpression(row.using_expression).includes(expectedExpression) &&
        normalizeExpression(row.check_expression).includes(expectedExpression),
      `${tableName}: one PUBLIC all-command policy enforces tenant USING and WITH CHECK`,
    );
  }

  const { rows: viewRows } = await client.query(
    `SELECT n.nspname AS schema_name, c.relname, c.relkind,
            (COALESCE(c.reloptions, ARRAY[]::text[]) @> ARRAY['security_invoker=true']::text[] OR
             COALESCE(c.reloptions, ARRAY[]::text[]) @> ARRAY['security_invoker=on']::text[])
              AS security_invoker
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND c.relkind IN ('v', 'm')
        AND has_table_privilege($1, c.oid, 'SELECT')`,
    [roleName],
  );
  const unsafeViews = viewRows.filter((row) => row.relkind === "m" || !row.security_invoker);
  assert(
    unsafeViews.length === 0,
    "role cannot read materialized views or views without security_invoker",
  );

  const { rows: functionRows } = await client.query(
    `SELECT p.oid::regprocedure::text AS signature
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND p.prosecdef
        AND has_function_privilege($1, p.oid, 'EXECUTE')`,
    [roleName],
  );
  assert(
    functionRows.length === 0,
    "role cannot execute non-system SECURITY DEFINER functions",
  );

  console.log("Connector role verification passed.");
} catch (err) {
  console.error(`Connector role verification failed: ${safeMessage(err)}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
