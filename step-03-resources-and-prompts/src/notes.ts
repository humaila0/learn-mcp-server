import { env } from "cloudflare:workers";

/**
 * A note as it is stored in Workers KV.
 *
 * KV is shared by every copy of the Worker, so a note written by one request is
 * visible to the next even when Cloudflare serves it from another isolate.
 * Nothing here is kept in module scope: the Worker holds no state of its own.
 */
export interface Note {
  id: string;
  title: string;
  body: string;
  createdAt: string;
}

/** Every note key starts with this, so list() can find notes without an index. */
const NOTE_PREFIX = "note:";

/**
 * KV list() returns keys in lexicographic order and has no "newest first"
 * option, so list_notes reads a bounded batch and sorts it by createdAt.
 * A real database does this in one indexed query; that arrives in step 5.
 */
const MAX_SCANNED = 100;

export function noteKey(id: string): string {
  return `${NOTE_PREFIX}${id}`;
}

export async function createNote(input: {
  title: string;
  body: string;
}): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID(),
    title: input.title,
    body: input.body,
    createdAt: new Date().toISOString(),
  };

  await env.NOTES.put(noteKey(note.id), JSON.stringify(note));

  return note;
}

export async function getNote(id: string): Promise<Note | null> {
  const value = await env.NOTES.get(noteKey(id), "json");
  return (value as Note | null) ?? null;
}

export interface NoteListResult {
  notes: Note[];
  /** How many notes were read before applying the caller's limit. */
  scanned: number;
  /** True when the caller's limit, or the scan cap, hid notes from the result. */
  truncated: boolean;
}

export async function listNotes(limit: number): Promise<NoteListResult> {
  const listed = await env.NOTES.list({
    prefix: NOTE_PREFIX,
    limit: MAX_SCANNED,
  });

  const values = await Promise.all(
    listed.keys.map((key) => env.NOTES.get(key.name, "json")),
  );

  const notes = (values as (Note | null)[])
    .filter((note): note is Note => note !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return {
    notes: notes.slice(0, limit),
    scanned: notes.length,
    truncated: notes.length > limit || listed.list_complete === false,
  };
}

/**
 * Deletes a note and returns it, so the caller can report what was removed.
 * Returns null when the id does not exist, which the tool turns into a
 * recoverable error rather than a silent success.
 */
export async function deleteNote(id: string): Promise<Note | null> {
  const note = await getNote(id);
  if (!note) return null;

  await env.NOTES.delete(noteKey(id));

  return note;
}
