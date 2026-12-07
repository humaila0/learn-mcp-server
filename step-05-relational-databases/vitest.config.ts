import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { testTimeout: 30_000 },
  plugins: [
    // Runs these tests inside the Workers runtime, with the Worker in
    // wrangler.jsonc loaded as the main worker.
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: { BETTER_AUTH_SECRET: "test-only-secret-at-least-32-characters-long" },
      },
    }),
  ],
});
