import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import {
  HYPERDRIVE_LOCAL_VAR,
  resolveHyperdriveLocalConnectionString,
} from "./scripts/lib.mjs";

/**
 * The Worker reaches Postgres only through the HYPERDRIVE binding, and the
 * test runtime emulates that binding from a local connection string. That
 * string lives in the git-ignored .dev.vars, so export it here — before the
 * Cloudflare plugin validates the bindings — without ever printing it.
 */
function exportHyperdriveLocalConnectionString(): void {
  if (process.env[HYPERDRIVE_LOCAL_VAR]) return;
  const connectionString = resolveHyperdriveLocalConnectionString();
  if (!connectionString) {
    throw new Error(
      `${HYPERDRIVE_LOCAL_VAR} is not set and .dev.vars has no CONNECTOR_DATABASE_URL. Copy .dev.vars.example to .dev.vars and fill in the connector URL for the Neon step-06-dev branch.`,
    );
  }
  process.env[HYPERDRIVE_LOCAL_VAR] = connectionString;
}

exportHyperdriveLocalConnectionString();

export default defineConfig({
  test: { testTimeout: 30_000 },
  plugins: [
    // Runs these tests inside the Workers runtime, with the Worker in
    // wrangler.jsonc loaded as the main worker.
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // The local workerd runtime's clock is one day behind this step's config date.
        compatibilityDate: "2026-12-07",
        bindings: { BETTER_AUTH_SECRET: "test-only-secret-at-least-32-characters-long" },
      },
    }),
  ],
});
