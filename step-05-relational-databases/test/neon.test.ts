import { describe, expect, it } from "vitest";
import { ping, query } from "../src/db/neon";

/**
 * These tests never touch a real database: they pin down how the module
 * behaves when the connection string is missing or unusable — exactly the
 * situations where a tool must fail with a clear message that contains no
 * credentials. Live queries against a test database are covered by
 * sales-tools.test.ts.
 */
describe("Neon connection module", () => {
  it("reports a clear error when DATABASE_URL is not configured", async () => {
    const result = await ping({} as Env);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("DATABASE_URL");
    }
    await expect(query({} as Env, "SELECT 1")).rejects.toThrow(/DATABASE_URL/);
  });

  it("keeps credentials out of a failed connection's error", async () => {
    const result = await ping({
      DATABASE_URL:
        "postgres://neonuser:SUPER_SECRET_PASSWORD_123@127.0.0.1:1/neondb?sslmode=require",
    } as Env);

    // Port 1 on localhost refuses instantly, so this fails fast and offline.
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.length).toBeGreaterThan(0);
      expect(result.error).not.toContain("SUPER_SECRET_PASSWORD_123");
      expect(result.error).not.toContain("neonuser:");
    }
  });
});
