import {
  ResourceNotFoundError,
  ResourceTemplate,
  type McpServer,
} from "@modelcontextprotocol/server";
import { getNote, listNotes } from "./notes";
import type { Caller } from "./identity";

/**
 * Every note gets a stable address, so a host can show the list, let a person
 * attach one, and read it without asking the model to call a tool. The URI is
 * the note's id, which never changes once created.
 */
export function noteUri(id: string): string {
  return `note://${id}`;
}

/** How many notes resources/list shows. Kept small so the list stays readable. */
const LIST_LIMIT = 50;

export function registerNotesResources(server: McpServer, caller: Caller): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // resources/list is answered from KV, so the list reflects the store,
      // not a hard-coded array. The template itself appears in
      // resources/templates/list.
      list: async () => {
        const { notes } = await listNotes(caller, LIST_LIMIT);
        return {
          resources: notes.map((note) => ({
            uri: noteUri(note.id),
            name: note.title,
            title: note.title,
            description: `Note saved ${note.createdAt}`,
            mimeType: "text/markdown",
          })),
        };
      },
    }),
    {
      title: "Notes",
      description:
        "A saved account note. Read note://<id> to get its title and text; list this template to see every note.",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      const id = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const note = await getNote(caller, id);

      // A missing note is a protocol error, not an empty document: the host
      // asked for an address that no longer exists, so it can drop it.
      if (!note) {
        throw new ResourceNotFoundError(
          uri.href,
          `No note with id "${id}". It may have been deleted.`,
        );
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: `# ${note.title}\n\n${note.body}\n\n_Saved ${note.createdAt}._`,
          },
        ],
      };
    },
  );
}
