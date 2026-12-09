#!/usr/bin/env node
/**
 * Safe connectivity check for the Neon database behind Step 06.
 *
 * Runs one cheap query with a bounded timeout and prints only the database
 * name and server clock — never the connection string or password, even when
 * the connection fails (credentials are stripped from error messages).
 *
 * Usage:  npm run db:ping
 *
 * Reads DATABASE_URL from the process environment, falling back to this
 * step's git-ignored .dev.vars (the file wrangler dev reads too). For this
 * step the URL must point at the Neon `step-06-dev` branch.
 * All connection-string handling lives in lib.mjs.
 */
import pg from "pg";
import { requireDatabaseUrl, safeMessage } from "./lib.mjs";

const url = requireDatabaseUrl();

const client = new pg.Client({
  connectionString: url,
  connectionTimeoutMillis: 10_000, // a dead endpoint must not hang the check
});
client.on("error", (err) => console.error(`[db:ping] connection error: ${safeMessage(err)}`));

try {
  await client.connect();
  const result = await client.query("SELECT current_database() AS db, now()::text AS now");
  const row = result.rows[0];
  console.log(`Connected: database=${row.db}, server_time=${row.now}`);
  console.log("Confirm this URL points at the Neon step-06-dev branch before running migrations.");
} catch (err) {
  console.error(`Connection failed: ${safeMessage(err)}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
