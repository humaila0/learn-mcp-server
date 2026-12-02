import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const MCP_URL = new URL("https://step-01.test/mcp");

/**
 * Sends the client's HTTP requests straight to this Worker's fetch handler,
 * without a real network. The client still speaks the real MCP protocol, so
 * this exercises the same code path a remote client would.
 */
function workerFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(input, init);
}

async function connectClient(): Promise<Client> {
  const client = new Client({ name: "step-01-test-client", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(MCP_URL, { fetch: workerFetch });
  await client.connect(transport);
  return client;
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const block = result.content.find((item) => item.type === "text");
  return block && block.type === "text" ? block.text : "";
}

describe("stateless MCP server", () => {
  it("lists greet and get_time with titles and schemas", async () => {
    const client = await connectClient();
    try {
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name).sort();

      expect(names).toEqual(["get_time", "greet"]);

      const greet = tools.find((tool) => tool.name === "greet");
      const getTime = tools.find((tool) => tool.name === "get_time");

      expect(greet?.title).toBe("Greet a person");
      expect(greet?.inputSchema.required).toContain("name");
      expect(greet?.annotations?.readOnlyHint).toBe(true);
      expect(getTime?.inputSchema.required ?? []).not.toContain("timezone");
      expect(getTime?.annotations?.readOnlyHint).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("keeps 20 concurrent greet calls independent", async () => {
    const client = await connectClient();
    try {
      // Warm the tool cache so each call also exercises output validation.
      await client.listTools();

      const names = Array.from({ length: 20 }, (_, index) => `Learner ${index + 1}`);
      const results = await Promise.all(
        names.map((name) => client.callTool({ name: "greet", arguments: { name } })),
      );

      results.forEach((result, index) => {
        const name = names[index];

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({ name });
        expect(textOf(result)).toContain(name);
      });
    } finally {
      await client.close();
    }
  });

  it("answers get_time in UTC by default and in a requested zone", async () => {
    const client = await connectClient();
    try {
      const defaultResult = await client.callTool({ name: "get_time", arguments: {} });
      const tokyoResult = await client.callTool({
        name: "get_time",
        arguments: { timezone: "Asia/Tokyo" },
      });

      expect(defaultResult.isError).toBeFalsy();
      expect(defaultResult.structuredContent).toMatchObject({ timezone: "UTC" });
      expect(defaultResult.structuredContent).toHaveProperty("iso");

      expect(tokyoResult.isError).toBeFalsy();
      expect(tokyoResult.structuredContent).toMatchObject({ timezone: "Asia/Tokyo" });
    } finally {
      await client.close();
    }
  });

  it("returns a recoverable tool error for an unknown time zone", async () => {
    const client = await connectClient();
    try {
      const result = await client.callTool({
        name: "get_time",
        arguments: { timezone: "Mars/Olympus_Mons" },
      });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Mars/Olympus_Mons");
    } finally {
      await client.close();
    }
  });
});
