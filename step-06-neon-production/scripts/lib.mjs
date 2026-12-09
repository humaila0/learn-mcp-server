/**
 * Shared helpers for this step's database scripts (db:ping, db:migrate,
 * db:anomalies). Everything that reads or sanitizes the connection string
 * lives here in one reviewable place — no script ever prints it.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** This step's folder, resolved from scripts/. */
export const stepDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Reads one key from .dev.vars (git-ignored) without printing anything from the file. */
export function loadDevVar(name) {
  try {
    const text = readFileSync(path.join(stepDir, ".dev.vars"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (match && match[1] === name) return match[2].replace(/^["']|["']$/g, "");
    }
  } catch {
    // No .dev.vars yet — fall through to the environment.
  }
  return undefined;
}

/** The URL to use: the environment first, then .dev.vars. Never logged. */
export function resolveDatabaseUrl() {
  return process.env.DATABASE_URL ?? loadDevVar("DATABASE_URL");
}

/**
 * The variable wrangler and miniflare look for to emulate a Hyperdrive
 * binding locally (its name ends with the binding name, HYPERDRIVE).
 */
export const HYPERDRIVE_LOCAL_VAR =
  "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

/**
 * The connection string the HYPERDRIVE binding is emulated from during
 * `wrangler dev` and the tests: an explicitly exported variable wins,
 * otherwise the connector URL for step-06-dev in .dev.vars. The Worker never
 * reads this itself — only the local binding does. Never logged.
 */
export function resolveHyperdriveLocalConnectionString() {
  return process.env[HYPERDRIVE_LOCAL_VAR] ?? loadDevVar("CONNECTOR_DATABASE_URL");
}

/** Strips credentials (scheme://user:password@) before a message is shown. */
export function safeMessage(err) {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\/\/[^@\s]*@/g, "//***@");
}

/** Returns the URL, or prints setup instructions and exits with code 1. */
export function requireDatabaseUrl() {
  const url = resolveDatabaseUrl();
  if (url) return url;
  console.error("DATABASE_URL is not set.");
  console.error("Add it to this step's .dev.vars (git-ignored) with the Neon");
  console.error("step-06-dev branch connection string:");
  console.error("  DATABASE_URL=postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require");
  process.exit(1);
}
