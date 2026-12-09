import { Client } from "pg";

export const CONNECTOR_ROLE_NAME = "learn_mcp_step_06_connector";

export interface DatabaseRoleStatus {
  roleName: string | null;
  isSuperuser: boolean;
  bypassRls: boolean;
}

interface RoleQueryClient {
  query(text: string): Promise<{ rows: DatabaseRoleStatus[] }>;
}

/** Fail closed if a Worker connection resolves to anything except the connector. */
export function assertConnectorRole(status: DatabaseRoleStatus): void {
  if (
    status.roleName !== CONNECTOR_ROLE_NAME ||
    status.isSuperuser ||
    status.bypassRls
  ) {
    throw new Error(
      `Worker database access requires role ${CONNECTOR_ROLE_NAME} with NOSUPERUSER and NOBYPASSRLS.`,
    );
  }
}

/** Reads the live PostgreSQL session identity and rejects unsafe connections. */
export async function verifyConnectorRole(client: RoleQueryClient): Promise<void> {
  const { rows } = await client.query(
    `SELECT current_user::text AS "roleName",
            r.rolsuper AS "isSuperuser",
            r.rolbypassrls AS "bypassRls"
       FROM pg_roles r
      WHERE r.rolname = current_user`,
  );
  assertConnectorRole(
    rows[0] ?? { roleName: null, isSuperuser: true, bypassRls: true },
  );
}

/**
 * The business database: Neon Postgres, reached from the Worker with
 * node-postgres (the driver Neon recommends). Sign-in data stays in D1 —
 * this module opens nothing but sales-data connections.
 *
 * Why one connection per call instead of a module-level pool: the Workers
 * runtime ties a TCP socket to the request that created it. Cloudflare's docs
 * put it plainly — sockets "cannot be created in global scope and shared
 * across requests" — and crossing contexts fails at runtime with "Cannot
 * perform I/O on behalf of a different request". So a connection is opened
 * inside the tool call that needs it and closed before the call returns:
 * no socket, and no row, ever outlives its request (book lesson 17.4). Step 6
 * puts this behind Hyperdrive: the Worker holds no database password at all —
 * the Hyperdrive config does — and the pool lives at the edge, where a pool
 * is allowed to live.
 */

/** Strips credentials from a message before it can reach a log or a tool result. */
export function safeMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\/\/[^@\s]*@/g, "//***@");
}

/**
 * The Worker's only path to Postgres: the Hyperdrive binding. In production
 * Hyperdrive holds the credentials and pools connections at the edge; in
 * `wrangler dev` and the tests the same binding is emulated from the
 * connector URL in .dev.vars, which points at the dev branch. Reading a URL
 * from anywhere else would put a database password inside the Worker.
 */
function hyperdriveConnectionString(env: Env): string {
  const url = env.HYPERDRIVE?.connectionString;
  if (!url) {
    throw new Error(
      "HYPERDRIVE binding is not configured. The Worker reaches Postgres only through Hyperdrive; for local runs the binding is emulated from CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE, which npm run dev and npm test set from the connector URL in .dev.vars.",
    );
  }
  return url;
}

/**
 * Runs `fn` with one dedicated connection and always closes it afterwards,
 * whether `fn` succeeds or fails. Every query in the Worker goes through
 * here, so no request can ever touch a socket another request opened.
 */
export async function withClient<T>(
  env: Env,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const url = hyperdriveConnectionString(env);

  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: 10_000, // a dead endpoint must never hang a tool call
  });

  // Without this, a dropped connection becomes an unhandled 'error' event
  // that crashes the request holding it. The failure is logged instead.
  client.on("error", (err: Error) => {
    console.error(`[neon] connection error: ${safeMessage(err)}`);
  });

  try {
    await client.connect();
    await verifyConnectorRole(client);
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Runs business queries in one transaction with the verified company bound to
 * that transaction. SET LOCAL semantics prevent a pooled connection carrying
 * one request's tenant into another request.
 */
export async function withTenant<T>(
  env: Env,
  orgId: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  if (!orgId.trim()) throw new Error("A verified organization is required for business data access.");

  return withClient(env, async (client) => {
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
  });
}

/**
 * Runs one parameterized query on its own connection and returns the rows.
 * Parameters keep data separate from SQL, so a value containing a quote can
 * never change the query's meaning — the model never writes SQL, and neither
 * does a string.
 */
export async function query<T = Record<string, unknown>>(
  env: Env,
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  return withClient(env, async (client) => {
    const result = await client.query(text, params);
    return result.rows as T[];
  });
}

/** Executes one business query with the company set for this transaction. */
export async function queryForTenant<T = Record<string, unknown>>(
  env: Env,
  orgId: string,
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  return withTenant(env, orgId, async (client) => {
    const result = await client.query(text, params);
    return result.rows as T[];
  });
}

export type PingResult =
  | { ok: true; serverTime: string }
  | { ok: false; error: string };

/**
 * Safe connection test: one cheap query with a bounded timeout that reports a
 * structured result instead of throwing. The error text is credential-stripped,
 * so a failure can be shown or logged without leaking the connection string.
 */
export async function ping(env: Env): Promise<PingResult> {
  if (!env.HYPERDRIVE?.connectionString) {
    return {
      ok: false,
      error:
        "HYPERDRIVE binding is not configured. The Worker reaches Postgres only through Hyperdrive; for local runs the binding is emulated from the connector URL in .dev.vars.",
    };
  }
  try {
    const rows = await query<{ now: string }>(env, "SELECT now()::text AS now");
    return { ok: true, serverTime: rows[0].now };
  } catch (err) {
    return { ok: false, error: safeMessage(err) };
  }
}
