import { defineConfig } from "drizzle-kit";

/**
 * Drizzle Kit reads the Better Auth schema and writes plain SQLite migration
 * files into `migrations/`. Wrangler then applies those files to D1 with
 * `wrangler d1 migrations apply`. Keeping the SQL as files (rather than
 * generating it at deploy time) means the schema a step expects is committed
 * and reviewable.
 */
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/auth-schema.ts",
  out: "./migrations",
});
