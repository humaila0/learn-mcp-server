import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

const MCP_URL = new URL("https://step-03.test/mcp");

/**
 * Sends the client's HTTP requests straight to this Worker's fetch handler,
 * with no network in between. The client still speaks the real MCP protocol,
 * so these tests exercise the same code path a remote client would.
 */
function workerFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  return exports.default.fetch(input, init);
}

async function connectClient(name = "step-03-test-client"): Promise<Client> {
  const client = new Client({ name, version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(MCP_URL, {
    fetch: workerFetch,
  });
  await client.connect(transport);
  return client;
}

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

function textOf(result: ToolResult): string {
  const block = result.content.find((item) => item.type === "text");
  return block && block.type === "text" ? block.text : "";
}

function createdId(result: ToolResult): string {
  return (result.structuredContent as { id: string }).id;
}

/** Notes live in KV, so clear them between tests instead of relying on order. */
beforeEach(async () => {
  const listed = await env.NOTES.list({ prefix: "note:" });
  await Promise.all(listed.keys.map((key) => env.NOTES.delete(key.name)));
});

describe("notes toolset", () => {
  it("advertises four notes tools with descriptions and annotations", async () => {
    const client = await connectClient();
    try {
      const { tools } = await client.listTools();
      const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "create_note",
        "delete_note",
        "get_note",
        "list_notes",
      ]);

      // Every tool is described, because the description is what the model reads.
      for (const tool of tools) {
        expect(tool.description?.length ?? 0).toBeGreaterThan(40);
      }

      expect(byName.list_notes.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
      expect(byName.get_note.annotations).toMatchObject({ readOnlyHint: true });
      expect(byName.create_note.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
      });
      expect(byName.delete_note.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
      });

      expect(byName.create_note.inputSchema.required).toEqual(["title", "body"]);
      expect(byName.create_note.description).toContain("remember");
    } finally {
      await client.close();
    }
  });

  it("creates, reads, lists and deletes one note", async () => {
    const client = await connectClient();
    try {
      const created = await client.callTool({
        name: "create_note",
        arguments: {
          title: "Karachi Foods price list",
          body: "Called Ali; wants the new price list on Friday.",
        },
      });

      expect(created.isError).toBeFalsy();
      const id = createdId(created);
      expect(id).toMatch(/^[0-9a-f-]{36}$/i);
      expect(textOf(created)).toContain("Karachi Foods price list");

      const fetched = await client.callTool({ name: "get_note", arguments: { id } });
      expect(fetched.isError).toBeFalsy();
      expect(fetched.structuredContent).toMatchObject({
        note: {
          id,
          title: "Karachi Foods price list",
          body: "Called Ali; wants the new price list on Friday.",
        },
      });

      const listed = await client.callTool({ name: "list_notes", arguments: {} });
      expect(listed.isError).toBeFalsy();
      expect(listed.structuredContent).toMatchObject({
        notes: [{ id, title: "Karachi Foods price list" }],
        truncated: false,
      });

      const deleted = await client.callTool({ name: "delete_note", arguments: { id } });
      expect(deleted.isError).toBeFalsy();
      expect(deleted.structuredContent).toMatchObject({
        id,
        title: "Karachi Foods price list",
        deleted: true,
      });

      const gone = await client.callTool({ name: "get_note", arguments: { id } });
      expect(gone.isError).toBe(true);
      expect(textOf(gone)).toContain("No note with id");
      expect(textOf(gone)).toContain("list_notes");
    } finally {
      await client.close();
    }
  });

  it("rejects invalid input before it reaches the store", async () => {
    const client = await connectClient();
    try {
      const emptyTitle = await client.callTool({
        name: "create_note",
        arguments: { title: "   ", body: "Something" },
      });
      expect(emptyTitle.isError).toBe(true);
      expect(textOf(emptyTitle).toLowerCase()).toContain("title");

      const longBody = await client.callTool({
        name: "create_note",
        arguments: { title: "Too long", body: "x".repeat(5001) },
      });
      expect(longBody.isError).toBe(true);

      const badId = await client.callTool({
        name: "get_note",
        arguments: { id: "not-a-uuid" },
      });
      expect(badId.isError).toBe(true);
      expect(textOf(badId)).toContain("id");

      // Nothing was written by the rejected calls.
      const listed = await client.callTool({ name: "list_notes", arguments: {} });
      expect(listed.structuredContent).toMatchObject({ notes: [] });
    } finally {
      await client.close();
    }
  });

  it("lists newest first and honours the limit", async () => {
    const client = await connectClient();
    try {
      for (const title of ["First", "Second", "Third"]) {
        await client.callTool({
          name: "create_note",
          arguments: { title, body: `Body of ${title}` },
        });
        // Separate milliseconds so createdAt ordering is unambiguous.
        await new Promise((resolve) => setTimeout(resolve, 2));
      }

      const listed = await client.callTool({
        name: "list_notes",
        arguments: { limit: 2 },
      });

      const structured = listed.structuredContent as {
        notes: { title: string }[];
        scanned: number;
        truncated: boolean;
      };

      expect(structured.notes.map((note) => note.title)).toEqual([
        "Third",
        "Second",
      ]);
      expect(structured.scanned).toBe(3);
      expect(structured.truncated).toBe(true);
      expect(textOf(listed)).toContain("Showing 2 of 3");
    } finally {
      await client.close();
    }
  });

  it("keeps 20 concurrent creates independent and readable", async () => {
    const client = await connectClient();
    try {
      const titles = Array.from({ length: 20 }, (_, index) => `Note ${index + 1}`);

      const created = await Promise.all(
        titles.map((title) =>
          client.callTool({
            name: "create_note",
            arguments: { title, body: `Body for ${title}` },
          }),
        ),
      );

      const ids = created.map(createdId);
      expect(new Set(ids).size).toBe(20);

      const fetched = await Promise.all(
        ids.map((id) => client.callTool({ name: "get_note", arguments: { id } })),
      );

      fetched.forEach((result, index) => {
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          note: { id: ids[index], title: titles[index] },
        });
      });
    } finally {
      await client.close();
    }
  });

  it("shares notes between clients, because the store is KV not memory", async () => {
    const writer = await connectClient("step-03-writer");
    const reader = await connectClient("step-03-reader");
    try {
      const created = await writer.callTool({
        name: "create_note",
        arguments: { title: "Shared note", body: "Written by one connection." },
      });
      const id = createdId(created);

      const readBack = await reader.callTool({
        name: "get_note",
        arguments: { id },
      });

      expect(readBack.isError).toBeFalsy();
      expect(readBack.structuredContent).toMatchObject({
        note: { id, title: "Shared note" },
      });
    } finally {
      await writer.close();
      await reader.close();
    }
  });
});
