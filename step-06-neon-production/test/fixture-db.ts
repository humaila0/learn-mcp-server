import { env } from "cloudflare:workers";
import { Client } from "pg";
import { safeMessage } from "../src/db/neon";

/**
 * Fixture transactions for the integration tests, run as the migration owner
 * (`DATABASE_URL`) — the same role `npm run db:migrate` uses.
 *
 * Fixtures must not go through `withTenant`: the Worker's connector role is
 * deliberately least-privilege (SELECT on most tables, INSERT on two, no
 * DELETE at all), so it can neither seed fixture rows nor delete them again.
 * Every RLS assertion still runs as the connector through
 * `withTenant`/`withClient`; only this test plumbing ever reads
 * `DATABASE_URL`, keeping the Worker's code path on the HYPERDRIVE binding.
 *
 * The tenant is set for the transaction anyway, so the helper behaves the
 * same whether or not the owner role is subject to the forced policies.
 */
export async function withOwnerTenant<T>(
  orgId: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  if (!orgId.trim()) throw new Error("Fixture transactions need an organization id.");
  const url = env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL (migration owner) is not configured in .dev.vars.");
  }

  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: 10_000, // a dead endpoint must never hang a test
  });
  // Without this, a dropped connection becomes an unhandled 'error' event.
  client.on("error", (err: Error) => {
    console.error(`[fixture] connection error: ${safeMessage(err)}`);
  });

  try {
    await client.connect();
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * An owner transaction that always rolls back, for the planted-bug tests:
 * they must break a policy, prove their detector fires against the broken
 * version, and leave the branch exactly as they found it.
 */
export async function withOwnerRollback<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const url = env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL (migration owner) is not configured in .dev.vars.");
  }

  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: 10_000,
  });
  client.on("error", (err: Error) => {
    console.error(`[fixture] connection error: ${safeMessage(err)}`);
  });

  try {
    await client.connect();
    await client.query("BEGIN");
    try {
      const result = await fn(client);
      await client.query("ROLLBACK");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  } finally {
    await client.end().catch(() => {});
  }
}
