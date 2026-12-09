Live `/mcp` URL: https://learn-mcp-step-06.humailafarooq77.workers.dev/mcp

## Implementation Summary

- **`list_orders`**: Paginated order list with optional filters (`date_from`, `date_to`, `customer_email`, `product_name`, `limit`, `cursor`) and opaque cursor pagination.
- **`get_sales_summary`**: Grouped sales totals (`month`, `product`, `customer`) with optional `date_from`/`date_to` bounds and overall totals (`revenue`, `units`, `orders`).
- **`create_order`**: Strict Zod validation, transactional insert of `orders` + `order_items` via `withTenant`, catalog `unit_price` copied from `products` (never from caller input), and recoverable error codes (`CUSTOMER_NOT_FOUND`, `PRODUCT_NOT_FOUND`, `DUPLICATE_ITEM`, `ORDER_NO_CONFLICT`).
- **Database & Security**: Cloudflare Hyperdrive (query caching disabled), least-privilege connector role (`NOBYPASSRLS`), and `ENABLE` + `FORCE ROW LEVEL SECURITY` on all five business tables (`categories`, `customers`, `products`, `orders`, `order_items`).

## Local Verification Results

- `npm run typecheck` (`wrangler types && tsc`): **Passed** (exit code 0)
- `npm test` (`vitest run`): **Passed** — **8 test files, 74/74 tests passed** (`query-org-scope.test.ts`, `oauth-network.test.ts`, `neon.test.ts`, `tenant-rls.test.ts`, `auth.test.ts`, `oauth-pages.test.ts`, `tenant-matrix.test.ts`, `sales-tools.test.ts`).

## Security Checks and Their Limitations

1. **Row-level security & `withTenant` (`test/tenant-rls.test.ts`)**
   - Every business table has `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`, with `USING (org_id = current_setting('app.tenant_id', true))` and the matching `WITH CHECK` policy.
   - `withTenant` opens a transaction and calls `set_config('app.tenant_id', $1, true)` so the setting is scoped to that single transaction and never leaks across pooled Hyperdrive connections.
   - **Limitation:** RLS only protects queries that run as a role without `BYPASSRLS` (verified by `db:verify-role` checking `rolbypassrls = false`) and does not cover `TRUNCATE`, `SECURITY DEFINER` functions, non-invoker views, or Hyperdrive query caching (which is turned off).

2. **Tenant Data Matrix (`test/tenant-matrix.test.ts`)**
   - Acts as one company against every business table and every MCP tool, asserting zero rows from another company are returned or writable.
   - **Catches:** A policy whose `WITH CHECK` is `true`, and a query executed outside `withTenant` (no `app.tenant_id` set).
   - **Limitation:** The data matrix **cannot** catch a tool query that omits `org_id = $1` in its `WHERE` clause, because Postgres RLS still filters out the other company's rows at runtime.

3. **Query-Level Org-Scope Check (`test/query-org-scope.test.ts`)**
   - Scans SQL string literals in `src/db/sales.ts` and `src/tools.ts` to verify every query touching a business table explicitly includes `org_id`.
   - **Catches:** A missing `org_id` filter in application SQL that the data matrix would miss.
   - **Limitation:** Static literal scanning cannot by itself prove that `withTenant` was called or that Postgres RLS policies are enabled—which is why all three checks are needed together.

## Manual Live Testing Steps (Claude & ChatGPT)

1. **Connect the MCP server**
   - Add `https://learn-mcp-step-06.humailafarooq77.workers.dev/mcp` as a custom MCP server in **Claude** (claude.ai / Claude Desktop) and **ChatGPT** (custom MCP server).
   - Complete the OAuth sign-in flow and grant consent.

2. **Test `list_orders`**
   - Prompt: *"List my first 5 orders, then show the next page using the cursor."*
   - Expected: Returns up to 5 orders newest-first with `nextCursor`, then the next page with no duplicates.

3. **Test `get_sales_summary`**
   - Prompt: *"Show me a sales summary grouped by month, and another grouped by product."*
   - Expected: Returns grouped rows plus overall `Totals: revenue=..., units=..., orders=...`.

4. **Test `create_order`**
   - Prompt: *"Create an order for `<existing-customer-email>` with 2 of `<existing-product-name>`."*
   - Expected: Returns a new `SO-####` order number, the catalog `unit_price`, and the computed `total`.
   - Error check: Try a non-existent customer or duplicate product in `items` and confirm a recoverable `CUSTOMER_NOT_FOUND` or `DUPLICATE_ITEM` message.

5. **Verify Auth, Org Isolation, and Unauthorized Access**
   - Unauthenticated `POST /mcp` returns `401` with OAuth protected-resource metadata.
   - Signed-in user only sees and creates rows for their own organization.

6. **Screenshots for Submission**
   - Save `claude.png` and `chatgpt.png` in `step-06-neon-production/` showing paging through orders and creating an order in Claude and ChatGPT.

## Reflection

- **What I learned:** How Hyperdrive connection pooling, transaction-scoped `set_config('app.tenant_id', $1, true)`, `FORCE ROW LEVEL SECURITY`, and query-level `org_id` checks work together as defense-in-depth.
- **What was hard and how I got past it:** Fixing `create_order` validation and SQL syntax issues (`DUPLICATE_ITEM` handling in `src/tools.ts` vs `src/db/sales.ts`, and a missing closing parenthesis in `nextOrderNo`).
- **What I will learn next on my own:** Multi-tenant isolation models (shared tables with RLS vs. dedicated Neon databases per enterprise tenant) in Step 07.
