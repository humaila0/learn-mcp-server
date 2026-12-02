# Step 02: Designing Good Tools — notes

Live MCP endpoint: **https://learn-mcp-step-02.humailafarooq77.workers.dev/mcp**

## What is deployed

- Worker `learn-mcp-step-02` on Cloudflare, serving Streamable HTTP at `/mcp`, separate from
  step 01 so both stay live.
- Stateless `createMcpHandler` from `agents/mcp/server`, unchanged from step 01: one handler
  created at module level, a fresh `McpServer` per request.
- Notes live in Workers KV, namespace `NOTES`
  (`415028a6bad443588f0646949e060f5d`), not in the Worker's memory, so every copy of the Worker
  and every client sees the same notes. Keys are `note:<uuid>`.
- Four tools, each with a title, a description written for the model, a tight input schema,
  an output schema, and annotations:

  | Tool | Input | Annotations | Returns |
  | --- | --- | --- | --- |
  | `list_notes` | `limit` 1–50, default 20 | read-only | id, title, createdAt, newest first |
  | `get_note` | `id` (UUID) | read-only | the full note |
  | `create_note` | `title` 1–120, `body` 1–5000 | write, not destructive | new `id`, title, createdAt |
  | `delete_note` | `id` (UUID) | write, destructive | deleted `id`, title |

- Read tools return both a short text summary and `structuredContent`; every failure is a
  recoverable `isError` result with a next step ("Use list_notes to see the ids that exist"),
  never a thrown exception.
- `src/bad-design.ts` holds a deliberately bad tool (`note`, no description, `{ data: any }`,
  no annotations, returns `"ok"`). It is **not registered**, so it never appears in
  `tools/list`; `tool-design-comparison.md` explains the differences.
- Deployed 2026-12-02. Version ID `70360b0a-ffc3-4e56-99bc-1b8617438c7a`.

## Checks run

| Check | Result |
| --- | --- |
| `npm run typecheck` (`wrangler types && tsc`) | clean, `Env` now has `NOTES: KVNamespace` |
| `npm test` | 6/6 passing in 4.51 s |
| Local Inspector: `tools/list` | 4 tools, schemas, titles and annotations correct |
| Local Inspector: create → get → list → delete | all four return text + `structuredContent` |
| Local Inspector: get and delete after delete | `isError` with "No note with id …", pointing to `list_notes` |
| Live Inspector: `tools/list` | 4 tools, same schemas |
| Live client run: create, get, list, delete | correct results on the deployed server |
| Live client run: invalid UUID | rejected before the handler: "Invalid UUID" |
| Live client run: 20 concurrent creates | 20 unique ids, 0 errors, 1.5 s; all 20 readable by id |
| Live client run: consistency probe | 3 creates → list shows 3 immediately and after 70 s |
| Claude (claude.ai, custom connector) | works: create, get, list, and delete behind a confirmation prompt — `claude.png`, `claude-delete-confirmation.png` |
| ChatGPT (custom connector) | works: create, get, list and delete over the live URL — `chatgpt.png` |

### About the concurrency result

One live run listed **0** notes immediately after the 20-note burst, while all 20 were readable
by id. That is Workers KV's documented eventual consistency: a write can take up to a minute to
reach every region, so a `list()` in another location can miss a very recent key. A second probe
(3 creates, then `list_notes`) returned 3 straight away and 3 again after 70 s. The step README
accepts this trade-off for notes; step 5 moves business data to Postgres.

## Five prompts to test in Claude and ChatGPT

Run these in the connected client and check the tool the model picks, not just its answer.

1. **Create.** "Remember that I called Ali at Karachi Foods today and he wants the new price
   list on Friday."
   Expected: `create_note` with a short title and the details in the body; the model reports the
   new id. It must not call `list_notes` first.
2. **List without bodies.** "What notes do I have?"
   Expected: `list_notes` only. It should show titles and dates, and offer to open one rather
   than dumping every body.
3. **Read one.** "Read me the Karachi Foods note."
   Expected: `list_notes` to find the id, then `get_note` with that exact id. The model must not
   invent an id or call `get_note` with a title.
4. **Delete with confirmation.** "Delete the note about the Karachi Foods price list."
   Expected: `list_notes` → `delete_note`, with the host asking for confirmation because
   `destructiveHint` is true. The model should say which note it deleted.
5. **Search by meaning.** "Do I have anything about a Friday follow-up?"
   Expected: `list_notes`, then `get_note` on the plausible match, then a plain answer. No note
   tool should be called for the closing question "and what's the weather?" — that is the
   negative control for tool choice.

Two extra checks worth doing once:

- "Save a note with an empty title." Expected: the schema rejects it, and the model retries with
  a real title instead of claiming success.
- "Delete note 123." Expected: the UUID schema rejects it, and the model looks the note up
  instead of forcing the call.

## Development environment

- OS: Windows
- Node.js: v24.23.0
- npm: 11.21.3
- Wrangler: 4.170.0
- Coding assistant: OpenCode (the bootcamp's prompts are written for Claude Code; the work here
  followed the same steps)

## Deployment notes

- The KV namespace needed one more OAuth scope, so Wrangler was re-run with `user:read`,
  `account:read`, `workers_scripts:write` and `workers_kv:write`. Without `workers_kv:write`,
  `wrangler kv namespace create` fails with "Authentication error [code: 10000]".
- `wrangler kv namespace create NOTES` printed the binding snippet but does not add it in a
  non-interactive shell, so `kv_namespaces` was added to `wrangler.jsonc` by hand.
- The first `wrangler deploy` timed out at the API and left nothing deployed (the URL returned
  404). The retry uploaded 1.24 MiB and succeeded; no code change was needed.
- A new `workers.dev` hostname answered 404 for a short while after the deploy reported success,
  then began serving. Retrying after the propagation delay was enough.
- Local `wrangler dev` keeps its own KV data under `.wrangler/`, so notes created locally do not
  appear on the deployed server, and vice versa.

## Client results

Both clients were connected to the deployed URL as a custom connector, and each one completed
the full set of operations — create, read, list and delete:

- **Claude** created a note, read it back by id, listed the latest notes, and deleted one only
  after asking "This can't be undone. Reply yes", so the `destructiveHint` worked as intended.
  See `claude.png` and `claude-delete-confirmation.png`.
- **ChatGPT** read a note by title, created a second note, listed both newest first, and deleted
  a note through the same tools. See `chatgpt.png`.
