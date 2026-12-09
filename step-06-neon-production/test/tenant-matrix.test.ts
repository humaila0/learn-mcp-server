import type { Client as McpClient } from "@modelcontextprotocol/client";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { query, withClient, withTenant } from "../src/db/neon";
import { withOwnerTenant } from "./fixture-db";
import { connectAs, createTestIdentity, type TestIdentity } from "./helpers";

/**
 * The tenant isolation matrix: every business table against two companies,
 * and every tool against two companies, run as the real connector role.
 *
 * The design is set by one empirical fact (see NOTES.md): the migration
 * owner has BYPASSRLS, so it cannot demonstrate row-level security at all.
 * Every enforcement assertion below therefore runs through the Worker's own
 * path — the connector role over the HYPERDRIVE binding — while fixtures are
 * seeded and deleted through the owner, which bypasses the policies.
 *
 * Three checks, each able to fail on its own:
 *   1. Read matrix  — per table: own row visible, the other company's row
 *                     invisible, in both directions, plus fail-closed when
 *                     no company (or the wrong company) is bound.
 *   2. Write matrix — per table: the connector's own row inserts and rolls
 *                     back; a foreign row is refused by WITH CHECK
 *                     ("row-level security"); a missing grant is refused by
 *                     the ACL ("permission denied").
 *   3. Tool matrix  — each of the seven tools returns only the calling
 *                     company's markers or its exact row count.
 *
 * Two planted bugs prove the checks fire (the third, a query missing
 * org_id, is caught by the static checker in query-org-scope.test.ts):
 * a weakened INSERT policy on orders, and a query that runs with no
 * company bound to its transaction.
 *
 * Fixtures: two fresh companies, each with one customer, one category, two
 * products, two orders and two lines, seeded through the owner and deleted
 * in afterAll, so the branch is left as it was found.
 */

type ToolResult = Awaited<ReturnType<McpClient["callTool"]>>;

type Table = "customers" | "categories" | "products" | "orders" | "order_items";
const TABLES: Table[] = ["customers", "categories", "products", "orders", "order_items"];
const WRITABLE: Table[] = ["orders", "order_items"]; // the connector's INSERT grants
const READ_ONLY: Table[] = ["customers", "categories", "products"];

interface TenantIds {
  categoryId: string;
  customerEmail: string;
  /** An order/product pair with no line yet, for the order_items probe. */
  lineOrderId: string;
  lineProductId: string;
}

/** Distinct marker values, so "whose row is this?" has one answer per company. */
const MARKERS = {
  A: {
    customer: "MATRIX-A Customer",
    category: "MATRIX-A Category",
    product: "MATRIX-A Product",
    orderNo: "SO-900101",
    orderNo2: "SO-900103",
    linePrice: 11.11,
    secondPrice: 12.0,
  },
  B: {
    customer: "MATRIX-B Customer",
    category: "MATRIX-B Category",
    product: "MATRIX-B Product",
    orderNo: "SO-900102",
    orderNo2: "SO-900104",
    linePrice: 22.22,
    secondPrice: 23.0,
  },
} as const;

type Side = keyof typeof MARKERS;

/** One parameterized count per table: how many rows carry this marker. */
const PROBE_SQL: Record<Table, string> = {
  customers: "SELECT count(*)::int AS n FROM customers WHERE customer_name = $1",
  categories: "SELECT count(*)::int AS n FROM categories WHERE category_name = $1",
  products: "SELECT count(*)::int AS n FROM products WHERE product_name = $1",
  orders: "SELECT count(*)::int AS n FROM orders WHERE order_no = $1",
  order_items: "SELECT count(*)::int AS n FROM order_items WHERE unit_price = $1::numeric",
};

function markerFor(table: Table, side: Side): string | number {
  const marker = MARKERS[side];
  switch (table) {
    case "customers":
      return marker.customer;
    case "categories":
      return marker.category;
    case "products":
      return marker.product;
    case "orders":
      return marker.orderNo;
    case "order_items":
      return marker.linePrice;
  }
}

let identityA: TestIdentity;
let identityB: TestIdentity;
let clientA: McpClient;
let clientB: McpClient;
let idsA: TenantIds;
let idsB: TenantIds;

function structured<T>(result: ToolResult): T {
  const value = (result as { structuredContent?: unknown }).structuredContent;
  if (!value) {
    throw new Error(`no structured content in: ${JSON.stringify(result).slice(0, 300)}`);
  }
  return value as T;
}

async function seedTenant(side: Side, orgId: string): Promise<TenantIds> {
  const marker = MARKERS[side];
  const email = `matrix-${side.toLowerCase()}@example.test`;
  // Fixture setup runs as the migration owner: the connector holds no INSERT
  // on these tables, and the owner bypasses RLS for seeding.
  return withOwnerTenant(orgId, async (client) => {
    const category = await client.query(
      "INSERT INTO categories (org_id, category_name) VALUES ($1, $2) RETURNING category_id",
      [orgId, marker.category],
    );
    await client.query(
      "INSERT INTO customers (org_id, customer_name, customer_email, customer_city) VALUES ($1, $2, $3, $4)",
      [orgId, marker.customer, email, `City ${side}`],
    );
    const productOne = await client.query(
      "INSERT INTO products (org_id, product_name, category_id, unit_price) VALUES ($1, $2, $3, $4) RETURNING product_id",
      [orgId, marker.product, category.rows[0].category_id, marker.linePrice.toFixed(2)],
    );
    const productTwo = await client.query(
      "INSERT INTO products (org_id, product_name, category_id, unit_price) VALUES ($1, $2, $3, $4) RETURNING product_id",
      [orgId, `${marker.product} Two`, category.rows[0].category_id, marker.secondPrice.toFixed(2)],
    );
    const orderOne = await client.query(
      "INSERT INTO orders (org_id, order_no, sale_date, customer_email) VALUES ($1, $2, DATE '2026-05-01', $3) RETURNING order_id",
      [orgId, marker.orderNo, email],
    );
    const orderTwo = await client.query(
      "INSERT INTO orders (org_id, order_no, sale_date, customer_email) VALUES ($1, $2, DATE '2026-05-02', $3) RETURNING order_id",
      [orgId, marker.orderNo2, email],
    );
    await client.query(
      "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 1, $4)",
      [orgId, orderOne.rows[0].order_id, productOne.rows[0].product_id, marker.linePrice.toFixed(2)],
    );
    await client.query(
      "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 1, $4)",
      [orgId, orderTwo.rows[0].order_id, productTwo.rows[0].product_id, marker.secondPrice.toFixed(2)],
    );
    return {
      categoryId: category.rows[0].category_id,
      customerEmail: email,
      lineOrderId: orderTwo.rows[0].order_id,
      lineProductId: productOne.rows[0].product_id,
    };
  });
}

/** Rows carrying `rowSide`'s marker, seen from a transaction bound to `tenantSide`. */
async function countVisible(tenantSide: Side, table: Table, rowSide: Side): Promise<number> {
  const orgId = tenantSide === "A" ? identityA.orgId : identityB.orgId;
  const rows = await withTenant(env, orgId, async (client) => {
    const result = await client.query(PROBE_SQL[table], [markerFor(table, rowSide)]);
    return result.rows as { n: number }[];
  });
  return rows[0].n;
}

type InsertOutcome =
  | "inserted" // the row went in (the caller must roll it back)
  | "rls-blocked" // WITH CHECK refused it: "row-level security"
  | "denied" // the ACL refused it: "permission denied"
  | "failed"; // anything else — a wrong reason fails the test on purpose

/**
 * One insert attempt as the connector, always rolled back. The outcome is
 * classified from the error text because Postgres uses the same SQLSTATE
 * (42501) for both an ACL denial and an RLS refusal.
 */
async function tryConnectorInsert(
  tenantSide: Side,
  rowSide: Side,
  table: Table,
  ids: TenantIds,
): Promise<InsertOutcome> {
  const tenantOrg = tenantSide === "A" ? identityA.orgId : identityB.orgId;
  const rowOrg = rowSide === "A" ? identityA.orgId : identityB.orgId;
  try {
    await withClient(env, async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantOrg]);
        await insertProbeRow(client, table, rowOrg, ids);
      } finally {
        await client.query("ROLLBACK").catch(() => {});
      }
    });
    return "inserted";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("row-level security")) return "rls-blocked";
    if (message.includes("permission denied")) return "denied";
    return "failed";
  }
}

/**
 * A row built only from literals that already exist for `orgId`, so the only
 * thing that can refuse it is the policy or the grant — never a foreign key
 * or a unique index looking for a row this transaction cannot see.
 */
async function insertProbeRow(
  client: Client,
  table: Table,
  orgId: string,
  ids: TenantIds,
): Promise<void> {
  const tag = randomUUID().replace(/-/g, "").slice(0, 10);
  switch (table) {
    case "customers":
      await client.query(
        "INSERT INTO customers (org_id, customer_name, customer_email, customer_city) VALUES ($1, $2, $3, $4)",
        [orgId, `Probe Customer ${tag}`, `probe-${tag}@example.test`, "Probe City"],
      );
      return;
    case "categories":
      await client.query("INSERT INTO categories (org_id, category_name) VALUES ($1, $2)", [
        orgId,
        `Probe Category ${tag}`,
      ]);
      return;
    case "products":
      await client.query(
        "INSERT INTO products (org_id, product_name, category_id, unit_price) VALUES ($1, $2, $3, '1.00')",
        [orgId, `Probe Product ${tag}`, ids.categoryId],
      );
      return;
    case "orders":
      await client.query(
        "INSERT INTO orders (org_id, order_no, sale_date, customer_email) VALUES ($1, $2, DATE '2026-01-05', $3)",
        [orgId, `SO-${tag}`, ids.customerEmail],
      );
      return;
    case "order_items": {
      // (lineOrderId, lineProductId) is a seeded pair with no line on it yet,
      // so a duplicate primary key cannot mask the policy's answer.
      await client.query(
        "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 1, '1.00')",
        [orgId, ids.lineOrderId, ids.lineProductId],
      );
      return;
    }
  }
}

async function policyRow(): Promise<{ qual: string; with_check: string }> {
  const rows = await withClient(env, async (client) => {
    const result = await client.query(
      `SELECT qual, with_check FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'orders' AND policyname = 'tenant_isolation_orders'`,
    );
    return result.rows as { qual: string; with_check: string }[];
  });
  if (rows.length !== 1) throw new Error(`expected exactly one orders policy, found ${rows.length}`);
  return rows[0];
}

beforeAll(async () => {
  identityA = await createTestIdentity();
  identityB = await createTestIdentity();
  clientA = await connectAs(identityA, "step-06-matrix-a");
  clientB = await connectAs(identityB, "step-06-matrix-b");
  idsA = await seedTenant("A", identityA.orgId);
  idsB = await seedTenant("B", identityB.orgId);
}, 120_000);

afterAll(async () => {
  await clientA?.close().catch(() => {});
  await clientB?.close().catch(() => {});
  // Cleanup is fixture work, so it runs as the owner: the connector holds no
  // DELETE grant on any table.
  for (const identity of [identityA, identityB]) {
    if (!identity) continue;
    await withOwnerTenant(identity.orgId, async (client) => {
      for (const table of ["order_items", "orders", "products", "customers", "categories"]) {
        await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [identity.orgId]);
      }
    });
  }
}, 120_000);

describe("table read matrix (connector)", () => {
  it("shows each company its own rows and none of the other's, on every table", async () => {
    for (const table of TABLES) {
      const own = await countVisible("A", table, "A");
      const foreign = await countVisible("A", table, "B");
      const otherOwn = await countVisible("B", table, "B");
      const otherForeign = await countVisible("B", table, "A");

      expect(own, `${table}: the company's own row must be visible`).toBe(1);
      expect(foreign, `${table}: the other company's row must be invisible`).toBe(0);
      expect(otherOwn, `${table}: symmetric — the other company sees its own row`).toBe(1);
      expect(otherForeign, `${table}: symmetric — and not the first company's`).toBe(0);
    }
  }, 60_000);

  it("fails closed when no company is bound to the transaction", async () => {
    // The bug-2 shape: correct SQL, but run on a connection where set_config
    // never ran. A missing tenant must yield nothing, not everything.
    const rows = await query<{ n: number }>(env, PROBE_SQL.orders, [MARKERS.A.orderNo]);
    expect(rows[0]?.n, "an unqualified query must see no rows").toBe(0);
  });

  it("fails closed for the wrong company, while its own rows stay visible", async () => {
    expect(await countVisible("B", "orders", "A")).toBe(0);
    expect(await countVisible("B", "orders", "B")).toBe(1);
  });
});

describe("table write matrix (connector)", () => {
  it("inserts its own order and line, and refuses the other company's", async () => {
    for (const table of WRITABLE) {
      expect(await tryConnectorInsert("A", "A", table, idsA), `${table}: own insert`).toBe(
        "inserted",
      );
      expect(await tryConnectorInsert("A", "B", table, idsB), `${table}: foreign insert`).toBe(
        "rls-blocked",
      );
      expect(await tryConnectorInsert("B", "A", table, idsA), `${table}: foreign insert, other way`).toBe(
        "rls-blocked",
      );
    }
  }, 60_000);

  it("holds no insert grant at all on customers, categories or products", async () => {
    for (const table of READ_ONLY) {
      // Least privilege: even the company's own row is refused, by the grant
      // rather than by the policy — the message says "permission denied".
      expect(await tryConnectorInsert("A", "A", table, idsA), `${table} must be insertable by no one but the owner`).toBe(
        "denied",
      );
    }
  }, 60_000);
});

describe("tool matrix", () => {
  it("answer_business_question returns only this company's products", async () => {
    const ask = async (client: McpClient): Promise<Record<string, unknown>[]> =>
      structured<{ rows: Record<string, unknown>[] }>(
        await client.callTool({ name: "answer_business_question", arguments: { question: "top_products" } }),
      ).rows;

    const fromA = JSON.stringify(await ask(clientA));
    const fromB = JSON.stringify(await ask(clientB));
    expect(fromA).toContain("MATRIX-A");
    expect(fromA).not.toContain("MATRIX-B");
    expect(fromB).toContain("MATRIX-B");
    expect(fromB).not.toContain("MATRIX-A");
  }, 60_000);

  it("compare_designs counts only this company's lines", async () => {
    const compare = async (client: McpClient): Promise<{ flat: { flat_rows: number }[]; normalized: { normalized_rows: number }[] }> =>
      structured(
        await client.callTool({ name: "compare_designs", arguments: { question: "line_counts" } }),
      );

    const fromA = await compare(clientA);
    // staging.flat_sales holds only the shared demo rows, so the flat side
    // finds none of this company's; the normalized side counts its two lines.
    // A leak on either side would count other companies' rows as well.
    expect(fromA.flat[0].flat_rows).toBe(0);
    expect(fromA.normalized[0].normalized_rows).toBe(2);

    const fromB = await compare(clientB);
    expect(fromB.flat[0].flat_rows).toBe(0);
    expect(fromB.normalized[0].normalized_rows).toBe(2);
  }, 60_000);

  it("describe_schema counts only this company's rows", async () => {
    const describe = async (client: McpClient): Promise<{ tables: { name: string; rowCount: number }[] }> =>
      structured(await client.callTool({ name: "describe_schema", arguments: {} }));

    for (const client of [clientA, clientB]) {
      const schema = await describe(client);
      const customers = schema.tables.find((table) => table.name === "customers");
      // Exactly this company's one customer. A query that lost its org_id
      // while row-level security was also down would count every company's.
      expect(customers?.rowCount, "customers rowCount must be this company's").toBe(1);
    }
  }, 60_000);

  it("get_sales_summary returns only this company's products", async () => {
    const summarize = async (client: McpClient): Promise<Record<string, unknown>[]> =>
      structured<{ rows: Record<string, unknown>[] }>(
        await client.callTool({ name: "get_sales_summary", arguments: { group_by: "product" } }),
      ).rows;

    const fromA = JSON.stringify(await summarize(clientA));
    const fromB = JSON.stringify(await summarize(clientB));
    expect(fromA).toContain("MATRIX-A");
    expect(fromA).not.toContain("MATRIX-B");
    expect(fromB).toContain("MATRIX-B");
    expect(fromB).not.toContain("MATRIX-A");
  }, 60_000);

  it("list_company_members returns exactly the caller's own membership", async () => {
    const members = async (client: McpClient): Promise<{ userId: string }[]> =>
      structured<{ members: { userId: string }[] }>(
        await client.callTool({ name: "list_company_members", arguments: {} }),
      ).members;

    const fromA = await members(clientA);
    const fromB = await members(clientB);
    expect(fromA).toHaveLength(1);
    expect(fromB).toHaveLength(1);
    expect(fromA[0].userId).toBe(identityA.userId);
    expect(fromB[0].userId).toBe(identityB.userId);
  }, 60_000);

  it("list_orders returns only this company's orders", async () => {
    const list = async (client: McpClient): Promise<Record<string, unknown>[]> =>
      structured<{ orders: Record<string, unknown>[] }>(
        await client.callTool({ name: "list_orders", arguments: { page_size: 25 } }),
      ).orders;

    const fromA = JSON.stringify(await list(clientA));
    const fromB = JSON.stringify(await list(clientB));
    expect(fromA).toContain("MATRIX-A");
    expect(fromA).not.toContain("MATRIX-B");
    expect(fromB).toContain("MATRIX-B");
    expect(fromB).not.toContain("MATRIX-A");
  }, 60_000);
});

describe("planted bugs: the checks must fire", () => {
  it("bug 1: a weakened INSERT policy lets a foreign order in, and is restored", async () => {
    // Baseline: the real policy refuses the foreign row.
    const baseline = await policyRow();
    expect(baseline.qual).toContain("current_setting('app.tenant_id'");
    expect(baseline.with_check).toContain("current_setting('app.tenant_id'");
    expect(await tryConnectorInsert("A", "B", "orders", idsB)).toBe("rls-blocked");

    // Plant the bug: WITH CHECK (true) — the policy no longer checks the
    // company of a new row. Committed by the owner (the only role that can
    // run DDL), then detected through the connector, then restored.
    try {
      await withOwnerTenant(identityA.orgId, async (client) => {
        await client.query("DROP POLICY tenant_isolation_orders ON public.orders");
        await client.query(
          `CREATE POLICY tenant_isolation_orders ON public.orders TO PUBLIC
             USING (org_id = current_setting('app.tenant_id', true))
             WITH CHECK (true)`,
        );
      });

      // The detector fires: the write matrix's foreign probe now succeeds.
      expect(
        await tryConnectorInsert("A", "B", "orders", idsB),
        "a weakened policy must let a foreign order through, or the check is worthless",
      ).toBe("inserted");
    } finally {
      // Restore the original text, whatever happened above.
      await withOwnerTenant(identityA.orgId, async (client) => {
        await client.query("DROP POLICY tenant_isolation_orders ON public.orders");
        await client.query(
          `CREATE POLICY tenant_isolation_orders ON public.orders TO PUBLIC
             USING (org_id = current_setting('app.tenant_id', true))
             WITH CHECK (org_id = current_setting('app.tenant_id', true))`,
        );
      });
    }

    // Residue-free: the stored policy matches the baseline exactly, and the
    // detector reports "blocked" again.
    const restored = await policyRow();
    expect(restored.qual).toBe(baseline.qual);
    expect(restored.with_check).toBe(baseline.with_check);
    expect(await tryConnectorInsert("A", "B", "orders", idsB)).toBe("rls-blocked");
  }, 60_000);

  it("bug 2: a query that forgets set_config sees nothing, so the read matrix fails", async () => {
    // Correct SQL, wrong plumbing: query() opens its own connection and never
    // binds a company, so the probe's own row is invisible and the matrix's
    // `expect(own).toBe(1)` assertion fails — which is the point.
    const rows = await query<{ n: number }>(env, PROBE_SQL.orders, [MARKERS.A.orderNo]);
    expect(rows[0]?.n, "without a bound company the probe must see nothing").toBe(0);

    // While the properly plumbed path sees exactly one.
    expect(await countVisible("A", "orders", "A")).toBe(1);
  }, 60_000);
});
