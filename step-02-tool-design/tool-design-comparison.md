# Bad tool design vs good tool design

This comparison backs prompt 6 of step 02. The bad tool lives in
`src/bad-design.ts` and is deliberately **not registered**, so it never reaches
`tools/list`; the good version is the `create_note` tool in `src/tools.ts`.

To see both in the Inspector, add `registerBadTool(server)` beside
`registerTools(server)` in `src/index.ts`, run `npm run dev`, compare the two
entries, then remove the call. Keep it unregistered in the deployed server: a
badly designed tool that the model can actually call is a bug, not a lesson.

## The two definitions side by side

| | Bad (`note`) | Good (`create_note`) |
| --- | --- | --- |
| **Name** | `note` — could be a noun, a verb or a lookup | `create_note` — verb plus object, and unique among the four notes tools |
| **Title** | none | "Create a note" |
| **Description** | none | Says when to use it, what it returns, the size limits, and when *not* to use it |
| **Input schema** | `{ data: any }` — accepts anything | `title` (1–120 chars) and `body` (1–5000 chars), both required and described |
| **Annotations** | none, so the host assumes the worst | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` |
| **Output** | `"ok"` | Text confirmation **and** structured `{ id, title, createdAt }` |
| **Errors** | none: bad input silently succeeds | Schema rejects bad input before the handler runs |

## Why the good version is called correctly more often

1. **The name carries the intent.** `create_note` says both the action and the
   object, and it sits next to `list_notes`, `get_note` and `delete_note`
   without colliding with any of them. `note` competes with all four, so the
   model has to guess.
2. **The description removes the guesswork.** The model chooses from
   descriptions, not code. `create_note` states its trigger ("the user asks you
   to remember something"), its limits and its exclusions ("not for questions,
   greetings…"). A tool with no description is chosen for anything vaguely
   note-shaped, including reads.
3. **The schema prevents the bad call instead of repairing it.** With
   `{ data: any }`, an empty title or a 50 KB body is accepted and stored, and
   the failure surfaces later as bad data. With the typed schema the call fails
   immediately with a message the model can act on.
4. **Annotations decide the confirmation prompt.** Because `create_note` is
   marked as a non-read-only, non-destructive write, hosts can ask for
   permission in the right places. An unannotated tool gets treated as risky by
   default, or worse, as safe.
5. **The result is usable.** Returning `"ok"` leaves the model unable to refer
   to what it created. Returning the id lets the next call be `get_note` or
   `delete_note` without a search round-trip.

## The cost of the bad version

The bad tool does not fail loudly; it fails quietly. The model picks it for the
wrong request, the handler accepts malformed input, the write lands in KV, and
the user sees a confident answer built on a call that should never have
happened. That is the failure mode step 02 exists to prevent.
