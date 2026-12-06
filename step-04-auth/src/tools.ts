import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createNote, deleteNote, getNote, listNotes } from "./notes";
import { notesChanged } from "./notify";
import type { Caller } from "./identity";

/**
 * Tool definitions are prompts. The model never reads this file, it only sees
 * the name, title, description, schemas and annotations below, so every string
 * here is written for the model to choose and fill in the right tool.
 */

const noteIdSchema = z
  .uuid()
  .describe(
    "The note's id, exactly as returned by list_notes or create_note. Do not guess it.",
  );

const noteSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  createdAt: z.string(),
});

const noteSchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  createdAt: z.string(),
});

/** Hints shared by the two read tools. */
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export function registerTools(server: McpServer, caller: Caller): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "Lists this workspace's notes, newest first, with each note's id, title and creation time. Use it when the user asks what notes exist, or when you need an id you do not have. It does not return note bodies: call get_note with an id to read one.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("How many notes to return, newest first. Defaults to 20."),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummarySchema),
        scanned: z.number(),
        truncated: z.boolean(),
      }),
      annotations: { title: "List notes", ...READ_ONLY },
    },
    async ({ limit }) => {
      const result = await listNotes(caller, limit);

      const header =
        result.notes.length === 0
          ? "No notes yet. Use create_note to add one."
          : `${result.notes.length} note(s), newest first:`;
      const lines = result.notes.map(
        (note) =>
          `- ${note.title} (id: ${note.id}, created ${note.createdAt})`,
      );
      const footer = result.truncated
        ? `Showing ${result.notes.length} of ${result.scanned}. Use a higher limit to see more.`
        : "";

      return {
        content: [
          {
            type: "text",
            text: [header, ...lines, footer].filter(Boolean).join("\n"),
          },
        ],
        structuredContent: {
          notes: result.notes.map(({ id, title, createdAt }) => ({
            id,
            title,
            createdAt,
          })),
          scanned: result.scanned,
          truncated: result.truncated,
        },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get a note",
      description:
        "Returns one note's full title, body and creation time by id. Use it when you already have an id from list_notes or create_note. If you only know the title, call list_notes first to find the id; titles are not unique.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: { title: "Get a note", ...READ_ONLY },
    },
    async ({ id }) => {
      const note = await getNote(caller, id);

      if (!note) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `No note with id "${id}". Nothing was read. Use list_notes to see the ids that exist.`,
            },
          ],
        };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(note, null, 2) }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Creates a note and returns its new id. Use it when the user asks you to remember something, such as a call summary or a follow-up. Requires a short title (max 120 characters) and the note text (max 5000 characters). Do not use it for questions, greetings or anything the user did not ask to keep.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1, "title must not be empty")
          .max(120, "title must be 120 characters or fewer")
          .describe(
            "Short label for the note, for example 'Karachi Foods price list'. Not the note's text.",
          ),
        body: z
          .string()
          .trim()
          .min(1, "body must not be empty")
          .max(5000, "body must be 5000 characters or fewer")
          .describe("The note's full text, as the user wants it kept."),
      }),
      outputSchema: z.object({
        id: z.string(),
        title: z.string(),
        createdAt: z.string(),
      }),
      annotations: {
        title: "Create a note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, body }) => {
      const note = await createNote(caller, { title, body });
      // A new note is a new resource, so tell subscribed hosts to re-list.
      notesChanged();

      return {
        content: [
          { type: "text", text: `Created note "${note.title}" (id: ${note.id}).` },
        ],
        structuredContent: {
          id: note.id,
          title: note.title,
          createdAt: note.createdAt,
        },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently deletes one note by id and returns the deleted note's title. This cannot be undone, so confirm with the user before calling it. If you only know the title, call list_notes first to find the id; do not delete by guessing an id.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({
        id: z.string(),
        title: z.string(),
        deleted: z.boolean(),
      }),
      annotations: {
        title: "Delete a note",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const note = await deleteNote(caller, id);

      if (!note) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `No note with id "${id}". Nothing was deleted. Use list_notes to see the ids that exist.`,
            },
          ],
        };
      }

      // The resource is gone, so subscribed hosts should drop it from the list.
      notesChanged();

      return {
        content: [
          {
            type: "text",
            text: `Deleted note "${note.title}" (id: ${note.id}).`,
          },
        ],
        structuredContent: { id: note.id, title: note.title, deleted: true },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the authenticated company's members and roles. Only a company admin can use this tool; the company is determined from your verified sign-in, never from tool input.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ userId: z.string(), name: z.string(), email: z.string(), role: z.string() })),
      }),
      annotations: { title: "List company members", ...READ_ONLY },
    },
    async () => {
      if (caller.role !== "admin") {
        return {
          isError: true,
          content: [{ type: "text", text: "Forbidden: only a company admin can list members." }],
        };
      }
      const result = await env.DB.prepare(
        "SELECT member.user_id AS userId, user.name AS name, user.email AS email, member.role AS role FROM member JOIN user ON user.id = member.user_id WHERE member.organization_id = ?1 ORDER BY user.name LIMIT 100",
      )
        .bind(caller.orgId)
        .all<{ userId: string; name: string; email: string; role: string }>();
      const members = result.results ?? [];
      return {
        content: [{ type: "text", text: `${members.length} company member(s).` }],
        structuredContent: { members },
      };
    },
  );
}
