import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
  assertConnectorRole,
  CONNECTOR_ROLE_NAME,
  ping,
  query,
  verifyConnectorRole,
} from "../src/db/neon";

/**
 * These tests never touch a real database: they pin down how the module
 * behaves when the connection is missing or unusable — exactly the
 * situations where a tool must fail with a clear message that contains no
 * credentials. Live queries against a test database are covered by
 * sales-tools.test.ts.
 */
describe("Neon connection module", () => {
  it("reports a clear error when the HYPERDRIVE binding is not configured", async () => {
    const result = await ping({} as Env);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("HYPERDRIVE");
    }
    await expect(query({} as Env, "SELECT 1")).rejects.toThrow(/HYPERDRIVE/);
  });

  it("keeps credentials out of a failed connection's error", async () => {
    const result = await ping({
      HYPERDRIVE: {
        connectionString:
          "postgres://neonuser:SUPER_SECRET_PASSWORD_123@127.0.0.1:1/neondb?sslmode=require",
      },
    } as unknown as Env);

    // Port 1 on localhost refuses instantly, so this fails fast and offline.
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.length).toBeGreaterThan(0);
      expect(result.error).not.toContain("SUPER_SECRET_PASSWORD_123");
      expect(result.error).not.toContain("neonuser:");
    }
  });

  it("runs with a real Hyperdrive binding in the test runtime", () => {
    // The integration suites only prove the Hyperdrive path if the binding is
    // really there: wrangler.jsonc declares it and vitest.config.ts supplies
    // its local connection string from the git-ignored .dev.vars.
    expect(env.HYPERDRIVE?.connectionString).toBeTruthy();
  });

  it("accepts only the dedicated non-superuser NOBYPASSRLS role", () => {
    expect(() =>
      assertConnectorRole({
        roleName: CONNECTOR_ROLE_NAME,
        isSuperuser: false,
        bypassRls: false,
      }),
    ).not.toThrow();

    expect(() =>
      assertConnectorRole({ roleName: "neondb_owner", isSuperuser: false, bypassRls: false }),
    ).toThrow(/requires role learn_mcp_step_06_connector/);
    expect(() =>
      assertConnectorRole({
        roleName: CONNECTOR_ROLE_NAME,
        isSuperuser: false,
        bypassRls: true,
      }),
    ).toThrow(/NOBYPASSRLS/);
    expect(() =>
      assertConnectorRole({ roleName: CONNECTOR_ROLE_NAME, isSuperuser: true, bypassRls: false }),
    ).toThrow(/NOSUPERUSER/);
    expect(() =>
      assertConnectorRole({ roleName: null, isSuperuser: true, bypassRls: true }),
    ).toThrow(/requires role learn_mcp_step_06_connector/);
  });

  it("checks current_user and rejects an unsafe live database session", async () => {
    const queryRole = vi.fn().mockResolvedValue({
      rows: [{ roleName: CONNECTOR_ROLE_NAME, isSuperuser: false, bypassRls: false }],
    });
    await expect(verifyConnectorRole({ query: queryRole })).resolves.toBeUndefined();
    expect(queryRole).toHaveBeenCalledWith(expect.stringContaining("current_user"));
    expect(queryRole).toHaveBeenCalledWith(expect.stringContaining("rolbypassrls"));

    const ownerQuery = vi.fn().mockResolvedValue({
      rows: [{ roleName: "neondb_owner", isSuperuser: false, bypassRls: true }],
    });
    await expect(verifyConnectorRole({ query: ownerQuery })).rejects.toThrow(
      /requires role learn_mcp_step_06_connector/,
    );

    const missingRoleQuery = vi.fn().mockResolvedValue({ rows: [] });
    await expect(verifyConnectorRole({ query: missingRoleQuery })).rejects.toThrow(
      /requires role learn_mcp_step_06_connector/,
    );
  });
});
