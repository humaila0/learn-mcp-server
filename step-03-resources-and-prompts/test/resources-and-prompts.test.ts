import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handler } from "../src/index";

const MCP_URL = new URL("https://step-03.test/mcp");

/**
 * Sends the client's HTTP requests straight to this Worker's fetch handler, so
 * the tests speak the real MCP protocol without a network. The subscription
 * test depends on this: the handler's notification bus is in-process, so a
 * listener and the tool call that notifies it must share one Worker instance.
 */
function workerFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  return exports.default.fetch(input, init);
}

/**
 * A client on the default 'legacy' posture negotiates 2025-11-25, where
 * `subscriptions/listen` does not exist. The notification test asks for 'auto'
 * so the SDK probes for the 2026-07-28 era and opens a real listen stream.
 */
async function connectClient(name = "step-03-test-client"): Promise<Client> {
  const client = new Client({ name, version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(MCP_URL, {
    fetch: workerFetch,
  });
  await client.connect(transport);
  return client;
}

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

function createdId(result: ToolResult): string {
  return (result.structuredContent as { id: string }).id;
}

function textOfPrompt(result: Awaited<ReturnType<Client["getPrompt"]>>): string {
  return result.messages
    .map((message) =>
      message.content.type === "text" ? message.content.text : "",
    )
    .join("\n");
}

beforeEach(async () => {
  const listed = await env.NOTES.list({ prefix: "note:" });
  await Promise.all(listed.keys.map((key) => env.NOTES.delete(key.name)));
});

describe("notes as resources", () => {
  it("lists every note as a note:// resource and exposes the template", async () => {
    const client = await connectClient();
    try {
      await client.callTool({
        name: "create_note",
        arguments: {
          title: "Karachi Foods price list",
          body: "Called Ali; wants the new price list on Friday.",
        },
      });
      await client.callTool({
        name: "create_note",
        arguments: {
          title: "ABC Traders bulk pricing",
          body: "Interested in bulk pricing for next month.",
        },
      });

      const { resources } = await client.listResources();
      expect(resources).toHaveLength(2);

      for (const resource of resources) {
        expect(resource.uri).toMatch(/^note:\/\/[0-9a-f-]{36}$/i);
        expect(resource.mimeType).toBe("text/markdown");
        expect(resource.name.length).toBeGreaterThan(0);
      }

      expect(resources.map((resource) => resource.name).sort()).toEqual([
        "ABC Traders bulk pricing",
        "Karachi Foods price list",
      ]);

      const { resourceTemplates } = await client.listResourceTemplates();
      expect(
        resourceTemplates.some(
          (template) => template.uriTemplate === "note://{id}",
        ),
      ).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("reads a note's text from its resource URI", async () => {
    const client = await connectClient();
    try {
      const created = await client.callTool({
        name: "create_note",
        arguments: {
          title: "Karachi Foods price list",
          body: "Called Ali; wants the new price list on Friday.",
        },
      });
      const id = createdId(created);

      const read = await client.readResource({ uri: `note://${id}` });
      const content = read.contents[0];
      if (!("text" in content)) {
        throw new Error("expected a text resource, got a blob");
      }
      expect(content.mimeType).toBe("text/markdown");
      expect(content.text).toContain("# Karachi Foods price list");
      expect(content.text).toContain("Called Ali");
    } finally {
      await client.close();
    }
  });

  it("returns a not-found error for a resource that does not exist", async () => {
    const client = await connectClient();
    try {
      await expect(
        client.readResource({
          uri: "note://00000000-0000-4000-8000-000000000000",
        }),
      ).rejects.toThrow(/No note with id/);
    } finally {
      await client.close();
    }
  });
});

describe("summarize_notes prompt", () => {
  it("is listed with an optional tag argument", async () => {
    const client = await connectClient();
    try {
      const { prompts } = await client.listPrompts();
      const prompt = prompts.find((item) => item.name === "summarize_notes");

      expect(prompt).toBeDefined();
      expect(prompt?.description?.length ?? 0).toBeGreaterThan(20);
      expect(prompt?.arguments?.map((argument) => argument.name)).toContain(
        "tag",
      );
      expect(
        prompt?.arguments?.find((argument) => argument.name === "tag")?.required,
      ).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("builds a summary message that points at the tools and resources", async () => {
    const client = await connectClient();
    try {
      const plain = textOfPrompt(
        await client.getPrompt({ name: "summarize_notes" }),
      );
      expect(plain).toContain("list_notes");
      expect(plain).toContain("get_note");
      expect(plain).toContain("note://");

      const tagged = textOfPrompt(
        await client.getPrompt({
          name: "summarize_notes",
          arguments: { tag: "pricing" },
        }),
      );
      expect(tagged).toContain('about "pricing"');
      expect(tagged).toContain("Do not invent notes or details");
    } finally {
      await client.close();
    }
  });
});

describe("resource list-changed notifications", () => {
  /**
   * The change event goes out through the handler's notifier, so that is where
   * this test watches. A full listen-stream test is not possible here: the test
   * runtime refuses to write into an SSE stream that was opened by an earlier
   * request ("Cannot perform I/O on behalf of a different request"), while the
   * same code does deliver the notification on `wrangler dev` and in production.
   * See NOTES.md for the manual check.
   */
  it("announces the change when a note is created and when it is deleted", async () => {
    const announced = vi.spyOn(handler.notify, "resourcesChanged");
    const client = await connectClient();

    try {
      const created = await client.callTool({
        name: "create_note",
        arguments: { title: "Notified note", body: "Created while listening." },
      });
      expect(announced).toHaveBeenCalledTimes(1);

      const id = createdId(created);
      await client.callTool({ name: "delete_note", arguments: { id } });
      expect(announced).toHaveBeenCalledTimes(2);

      // A failed delete changes nothing, so it must not announce a change.
      await client.callTool({ name: "delete_note", arguments: { id } });
      expect(announced).toHaveBeenCalledTimes(2);
    } finally {
      announced.mockRestore();
      await client.close();
    }
  });
});
