#!/usr/bin/env node
/**
 * Applies the numbered SQL files in db/migrations/ to the database
 * DATABASE_URL points at — for this step, the Neon step-06-dev branch.
 *
 * The runner lives in this project rather than in a hosted tool so the same
 * files apply to any branch the URL names (dev now, a fresh branch or
 * production later) and so the learner can read every line of it.
 *
 * Each file runs in its own transaction and is recorded in schema_migrations,
 * so a migration applies exactly once, in filename order, and a failure
 * leaves the database exactly as it was.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { requireDatabaseUrl, safeMessage, stepDir } from "./lib.mjs";

const migrationsDir = path.join(stepDir, "db", "migrations");
const files = readdirSync(migrationsDir)
  .filter((file) => file.endsWith(".sql"))
  .sort(); // 0001_…, 0002_… — lexicographic order is numeric order here

const url = requireDatabaseUrl();
const client = new pg.Client({
  connectionString: url,
  connectionTimeoutMillis: 10_000, // a dead endpoint must not hang the run
});
client.on("error", (err) => console.error(`[migrate] connection error: ${safeMessage(err)}`));

try {
  await client.connect();

  // Which files have already run, so re-running is safe and never re-applies.
  await client.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (" +
      "filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
  );
  const { rows } = await client.query("SELECT filename FROM schema_migrations");
  const done = new Set(rows.map((row) => row.filename));

  let applied = 0;
  for (const file of files) {
    if (done.has(file)) {
      console.log(`skip  ${file} (already applied)`);
      continue;
    }
    const sql = readFileSync(path.join(migrationsDir, file), "utf8");
    try {
      await client.query("BEGIN");
      await client.query(sql); // multi-statement file, one transaction
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
      await client.query("COMMIT");
      console.log(`apply ${file}`);
      applied++;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw new Error(`${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log(applied === 0 ? "Database is up to date." : `Applied ${applied} migration(s).`);
} catch (err) {
  console.error(`Migration failed: ${safeMessage(err)}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
