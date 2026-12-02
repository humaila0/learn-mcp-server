import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * A deliberately bad tool, kept only for the comparison in
 * `tool-design-comparison.md`. It is NOT registered in `src/index.ts`, so it
 * never appears in `tools/list` and the model never sees it. To see the
 * difference for yourself, call `registerBadTool(server)` next to
 * `registerTools(server)` in `src/index.ts` and re-run `npm run dev`, then
 * compare the two entries in the Inspector; remove the call afterwards.
 *
 * Every choice here is the opposite of the notes toolset:
 * - the name `note` could be a verb or a noun, and does not say what it does
 * - there is no description at all
 * - the schema accepts anything, so bad input reaches the handler
 * - there are no annotations, so the host cannot tell a read from a write
 * - it returns a bare "ok", so the model learns nothing it can act on
 */
export function registerBadTool(server: McpServer): void {
  server.registerTool(
    "note",
    {
      inputSchema: z.object({ data: z.any() }),
    },
    async () => ({ content: [{ type: "text", text: "ok" }] }),
  );
}
