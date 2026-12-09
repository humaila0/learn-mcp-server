import { randomUUID } from "node:crypto";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { safeMessage, withClient, withTenant } from "../src/db/neon";
import { withOwnerTenant } from "./fixture-db";

interface TenantFixture {
  orgId: string;
  categoryId: string;
  customerEmail: string;
  productId: string;
  orderId: string;
}

const organizationA = `rls-a-${randomUUID()}`;
const organizationB = `rls-b-${randomUUID()}`;
const finalTables = ["customers", "categories", "products", "orders", "order_items"] as const;
let tenantA: TenantFixture;
let tenantB: TenantFixture;
const createdOrganizations: string[] = [];

async function createFixture(orgId: string, suffix: string): Promise<TenantFixture> {
  // Fixture setup runs as the migration owner: the connector has no INSERT on
  // these tables. RLS assertions below still run through the connector.
  return withOwnerTenant(orgId, async (client) => {
    const category = await client.query(
      "INSERT INTO categories (org_id, category_name) VALUES ($1, $2) RETURNING category_id",
      [orgId, `RLS ${suffix} ${randomUUID()}`],
    );
    const customerEmail = `rls-${suffix}-${randomUUID()}@example.test`;
    await client.query(
      `INSERT INTO customers (org_id, customer_name, customer_email, customer_city)
       VALUES ($1, $2, $3, $4)`,
      [orgId, `RLS Customer ${suffix}`, customerEmail, "Test City"],
    );
    const product = await client.query(
      `INSERT INTO products (org_id, product_name, category_id, unit_price)
       VALUES ($1, $2, $3, 10.00) RETURNING product_id`,
      [orgId, `RLS Product ${suffix} ${randomUUID()}`, category.rows[0].category_id],
    );
    const order = await client.query(
      `INSERT INTO orders (org_id, order_no, sale_date, customer_email)
       VALUES ($1, $2, DATE '2026-01-01', $3) RETURNING order_id`,
      [orgId, `RLS-${suffix}-${randomUUID()}`, customerEmail],
    );
    await client.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, 1, 10.00)`,
      [orgId, order.rows[0].order_id, product.rows[0].product_id],
    );

    return {
      orgId,
      categoryId: category.rows[0].category_id as string,
      customerEmail,
      productId: product.rows[0].product_id as string,
      orderId: order.rows[0].order_id as string,
    };
  });
}

async function expectTenantWriteDenied(
  tenantId: string,
  sql: string,
  params: unknown[],
): Promise<void> {
  try {
    await withTenant(env, tenantId, async (client) => {
      await client.query(sql, params);
      const allowed = new Error("RLS unexpectedly allowed a cross-tenant write") as Error & {
        code: string;
      };
      allowed.code = "TEST_WRITE_ALLOWED";
      throw allowed; // withTenant rolls back even if a broken policy allowed it
    });
  } catch (err) {
    if ((err as { code?: string }).code === "42501") return;
    throw err;
  }
  throw new Error("RLS unexpectedly allowed a cross-tenant write");
}

describe("tenant row-level security", () => {
  beforeAll(async () => {
    const rlsReady = await withClient(env, async (client) => {
      const { rows } = await client.query(
        `SELECT count(*)::int AS count
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname = ANY($1::text[])
            AND c.relrowsecurity
            AND c.relforcerowsecurity`,
        [[...finalTables]],
      );
      return rows[0].count as number;
    });
    if (rlsReady !== finalTables.length) {
      throw new Error("Apply migration 0006_tenant_row_level_security.sql before the RLS tests.");
    }
    tenantA = await createFixture(organizationA, "a");
    createdOrganizations.push(organizationA);
    tenantB = await createFixture(organizationB, "b");
    createdOrganizations.push(organizationB);
  }, 60_000);

  afterAll(async () => {
    const cleanupFailures: string[] = [];
    for (const orgId of [...createdOrganizations].reverse()) {
      try {
        // Cleanup is fixture work too, so it runs as the owner: the connector
        // holds no DELETE grant on any table.
        await withOwnerTenant(orgId, async (client) => {
          for (const table of [...finalTables].reverse()) {
            await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
          }
        });
      } catch (err) {
        cleanupFailures.push(`${orgId}: ${safeMessage(err)}`);
      }
    }
    if (cleanupFailures.length > 0) {
      throw new Error(`RLS fixture cleanup failed: ${cleanupFailures.join("; ")}`);
    }
  }, 60_000);

  it("fails closed without a tenant and hides the other tenant in every final table", async () => {
    await withClient(env, async (client) => {
      for (const table of finalTables) {
        const { rows } = await client.query(
          `SELECT org_id FROM ${table} WHERE org_id = ANY($1::text[])`,
          [[organizationA, organizationB]],
        );
        expect(rows).toEqual([]);
      }
    });

    await withTenant(env, organizationA, async (client) => {
      for (const table of finalTables) {
        const { rows } = await client.query(
          `SELECT org_id FROM ${table} WHERE org_id = ANY($1::text[])`,
          [[organizationA, organizationB]],
        );
        expect(rows).toEqual([{ org_id: organizationA }]);
      }
    });
  });

  it("rejects inserts for another organization on every final table", async () => {
    await expectTenantWriteDenied(
      organizationA,
      `INSERT INTO customers (org_id, customer_name, customer_email, customer_city)
       VALUES ($1, 'Wrong tenant', $2, 'Nowhere')`,
      [organizationB, `wrong-${randomUUID()}@example.test`],
    );
    await expectTenantWriteDenied(
      organizationA,
      "INSERT INTO categories (org_id, category_name) VALUES ($1, $2)",
      [organizationB, `Wrong tenant ${randomUUID()}`],
    );
    await expectTenantWriteDenied(
      organizationA,
      `INSERT INTO products (org_id, product_name, category_id, unit_price)
       VALUES ($1, $2, $3, 10.00)`,
      [organizationB, `Wrong tenant ${randomUUID()}`, tenantB.categoryId],
    );
    await expectTenantWriteDenied(
      organizationA,
      `INSERT INTO orders (org_id, order_no, sale_date, customer_email)
       VALUES ($1, $2, DATE '2026-01-01', $3)`,
      [organizationB, `Wrong tenant ${randomUUID()}`, tenantB.customerEmail],
    );
    await expectTenantWriteDenied(
      organizationA,
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, 1, 10.00)`,
      [organizationB, tenantB.orderId, tenantB.productId],
    );
  });

  it("rejects changing an owned row to another organization", async () => {
    await expectTenantWriteDenied(
      organizationA,
      "UPDATE categories SET org_id = $1 WHERE org_id = $2 AND category_id = $3",
      [organizationB, organizationA, tenantA.categoryId],
    );
  });
});
