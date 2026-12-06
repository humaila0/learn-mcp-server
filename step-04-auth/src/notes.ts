import { env } from "cloudflare:workers";
import type { Caller } from "./identity";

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
function notePrefix(caller: Caller): string {
  return `org:${caller.orgId}:user:${caller.userId}:note:`;
}

/**
 * KV list() returns keys in lexicographic order and has no "newest first"
 * option, so list_notes reads a bounded batch and sorts it by createdAt.
 * A real database does this in one indexed query; that arrives in step 5.
 */
const MAX_SCANNED = 100;

export function noteKey(caller: Caller, id: string): string {
  return `${notePrefix(caller)}${id}`;
}

export async function createNote(caller: Caller, input: {
  title: string;
  body: string;
}): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID(),
    title: input.title,
    body: input.body,
    createdAt: new Date().toISOString(),
  };

  await env.NOTES.put(noteKey(caller, note.id), JSON.stringify(note));

  return note;
}

export async function getNote(caller: Caller, id: string): Promise<Note | null> {
  const value = await env.NOTES.get(noteKey(caller, id), "json");
  return (value as Note | null) ?? null;
}

export interface NoteListResult {
  notes: Note[];
  /** How many notes were read before applying the caller's limit. */
  scanned: number;
  /** True when the caller's limit, or the scan cap, hid notes from the result. */
  truncated: boolean;
}

export async function listNotes(caller: Caller, limit: number): Promise<NoteListResult> {
  const listed = await env.NOTES.list({
    prefix: notePrefix(caller),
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
export async function deleteNote(caller: Caller, id: string): Promise<Note | null> {
  const note = await getNote(caller, id);
  if (!note) return null;

  await env.NOTES.delete(noteKey(caller, id));

  return note;
}
