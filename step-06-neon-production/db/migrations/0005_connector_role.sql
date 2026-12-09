-- The Worker connects as this role; the migration owner remains responsible
-- for schema changes. Set its password separately through a secure channel
-- before configuring Hyperdrive. Never put a database password in this file.
--
-- NOINHERIT and the absence of role memberships keep this role's authority
-- limited to the explicit grants below. NOBYPASSRLS is required so future
-- row-level-security policies apply to Worker queries.

CREATE ROLE learn_mcp_step_06_connector
  WITH LOGIN
       NOSUPERUSER
       NOCREATEDB
       NOCREATEROLE
       NOINHERIT
       NOREPLICATION
       NOBYPASSRLS;

-- CONNECT is required for Hyperdrive, and granting it explicitly avoids
-- relying on a project-wide default privilege on PUBLIC.
DO $$
BEGIN
  EXECUTE format(
    'GRANT CONNECT ON DATABASE %I TO learn_mcp_step_06_connector',
    current_database()
  );
END $$;

-- The current read-only tools inspect both final business tables and the
-- teaching stages. The planned create_order tool only needs INSERT on the
-- order header and lines; it does not need UPDATE, DELETE, or TRUNCATE.
GRANT USAGE ON SCHEMA public, staging TO learn_mcp_step_06_connector;

GRANT SELECT ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items,
  staging.flat_sales,
  staging.flat_sales_1nf,
  staging.orders_2nf,
  staging.products_2nf,
  staging.order_items_2nf
TO learn_mcp_step_06_connector;

GRANT INSERT ON TABLE
  public.orders,
  public.order_items
TO learn_mcp_step_06_connector;
