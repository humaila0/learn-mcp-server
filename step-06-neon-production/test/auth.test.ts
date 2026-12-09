import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { connectAs, createTestIdentity, MCP_URL, workerFetch } from "./helpers";

describe("OAuth protection and tenant roles", () => {
  it("rejects missing and invalid bearer tokens with protected-resource discovery", async () => {
    for (const token of [undefined, "not-a-valid-token"]) {
      const response = await workerFetch(MCP_URL, token ? {
        headers: { authorization: `Bearer ${token}` },
      } : undefined);
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");
      expect(await response.text()).toContain('"error"');
    }
  });

  it("rejects a valid token without the MCP access scope", async () => {
    const identity = await createTestIdentity("openid");
    const response = await workerFetch(MCP_URL, {
      headers: { authorization: `Bearer ${identity.accessToken}` },
    });
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain("insufficient_scope");
    expect(response.headers.get("www-authenticate")).toContain("mcp:access");
  });

  it("rechecks the current company role and limits member listing to admins", async () => {
    const identity = await createTestIdentity();
    const client = await connectAs(identity);
    try {
      await env.DB.prepare(
        "UPDATE member SET role = 'member' WHERE user_id = ?1 AND organization_id = ?2",
      ).bind(identity.userId, identity.orgId).run();

      const denied = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(denied.isError).toBe(true);
      expect(denied.content).toContainEqual(expect.objectContaining({
        type: "text",
        text: expect.stringContaining("Forbidden"),
      }));

      await env.DB.prepare(
        "UPDATE member SET role = 'admin' WHERE user_id = ?1 AND organization_id = ?2",
      ).bind(identity.userId, identity.orgId).run();
      const allowed = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(allowed.isError).toBeFalsy();
      expect(allowed.structuredContent).toMatchObject({
        members: [expect.objectContaining({ userId: identity.userId, role: "admin" })],
      });
    } finally {
      await client.close();
    }
  });
});
