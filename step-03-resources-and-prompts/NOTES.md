# Step 03: Resources and Prompts — notes

Live MCP endpoint: **https://learn-mcp-step-03.humailafarooq77.workers.dev/mcp**

## What is deployed

- Worker `learn-mcp-step-03`, serving Streamable HTTP at `/mcp`, separate from steps 01 and 02 so
  all three stay live. Version ID `30f942f9-450b-4fca-a2ac-a93846bfc895`, deployed 2026-12-02.
- Still the stateless `createMcpHandler` from `agents/mcp/server`: one handler at module level, a
  fresh `McpServer` per request, no state in memory between requests.
- A **new** KV namespace `NOTES` (`4419794981244f6d9efcd0dde494f730`) instead of step 02's
  (`415028a6bad443588f0646949e060f5d`), so creating and deleting notes here can never disturb the
  step 02 demo. Keys are still `note:<uuid>`.
- The four step 02 tools, unchanged, plus resources, one prompt and change notifications:

  | Primitive | Name | What it does |
  | --- | --- | --- |
  | Tool | `list_notes`, `get_note`, `create_note`, `delete_note` | the same four tools as step 02 |
  | Resource | `note://{id}` | each note as `text/markdown`: `# title`, the body, then `_Saved <date>._` |
  | Resource template | `note://{id}` | listed in `resources/templates/list`, so a host knows the URI shape |
  | Prompt | `summarize_notes` | optional `tag` (1–60 chars) that focuses the summary |

- `resources/list` is answered from KV by the template's `list` callback (newest 50 notes), not
  from a hard-coded array, so the list always matches the store.
- Reading a deleted or unknown id throws `ResourceNotFoundError`, which reaches the client as a
  protocol error naming the URI. It is deliberately not an empty document: the host asked for an
  address that no longer exists and can drop it.
- `create_note` and a successful `delete_note` call `notesChanged()`, which publishes
  `notifications/resources/list_changed` through the handler's own notifier
  (`setNotifier(handler.notify)`). A failed delete publishes nothing, because nothing changed.
- Files: `src/resources.ts` (template, list and read), `src/prompts.ts` (the prompt),
  `src/notify.ts` (the notifier seam), `src/tools.ts` (the four tools plus the two notification
  calls), `src/index.ts` (wiring).

## Checks run

| Check | Result |
| --- | --- |
| `npm run typecheck` (`wrangler types && tsc`) | clean |
| `npm test` | 12/12 passing in 4.3 s: 6 step 02 tests + 6 new ones |
| Local Inspector: `resources/list` | the note appears as `note://<uuid>`, `text/markdown`, with its title and save time |
| Local Inspector: `resources/templates/list` | one template, `note://{id}`, with title and description |
| Local Inspector: `resources/read note://<uuid>` | `# Karachi Foods price list`, body, saved date |
| Local Inspector: `resources/read` an unknown id | protocol error "No note with id …" |
| Local Inspector: `prompts/list` | `summarize_notes`, one optional `tag` argument |
| Local Inspector: `prompts/get` without a tag | "Summarize my notes." plus instructions to use `list_notes`, `get_note` and `note://` |
| Local Inspector: `prompts/get tag=pricing` | "Summarize my notes about \"pricing\"." plus the no-invention rule |
| Local dev notification probe (`wrangler dev`) | 2/2 delivered: one on create, one on delete |
| Live client run: create, `resources/list`, templates, read, unknown id | all correct on the deployed URL |
| Live client run: `prompts/list`, `prompts/get` with and without `tag` | correct text on the deployed URL |
| Live client run: 20 concurrent creates | 20 unique ids, 0 errors, 1.9 s; `resources/list` showed 20 |
| Live notification probe | create missed, delete delivered — see below |
| MCP Inspector (screenshot) | connected to `learn-mcp-step-03`; `resources/list` OK in 655 ms, `prompts/get` with tag `customer` OK in 162 ms; prompt text correct — `inspector.png` |
| Claude (custom connector) | ran `summarize_notes` with tag `customer`; correctly abstained and listed the titles that exist — `claude.png` |
| ChatGPT (custom connector) | created, listed and read a note through its resource (3 of 4 steps); the prompt is not exposed to it yet — `chatgpt.png` |

### About the notification result

Notifications are published on the handler's in-process bus, and that bus lives inside one Worker
instance. Cloudflare may answer the `subscriptions/listen` stream on one instance and the
`create_note` call on another, so delivery is best effort. On the live probe the delete landed on
the same instance and arrived; the create did not. On local `wrangler dev` there is one instance,
so both arrived. A host that misses a notification still gets the right answer the next time it
calls `resources/list`, which is why this is acceptable for the step; a guaranteed bus needs a
shared store such as a Durable Object, which is step 11.

The test suite does not assert delivery end to end. The test runtime refuses to write into an SSE
stream opened by an earlier request ("Cannot perform I/O on behalf of a different request"), even
though the same code delivers the notification on `wrangler dev` and in production. So the test
watches the real notifier (`vi.spyOn(handler.notify, "resourcesChanged")`) and asserts one call on
create, one on delete, and none on a delete that found nothing. The manual probe above covers
delivery itself.

### About KV consistency

KV is eventually consistent. Right after the first deploy, one 20-note burst showed 1 resource in
`resources/list` for a few seconds, while every note was readable by id; a later burst of 20
showed 20 immediately and stayed at 20 after 60 s. Nothing in the code changes this: `list_notes`
and `resources/list` read the same KV keys. Step 05 moves business data to Postgres.

## Why prompts are rarely used, and how skills differ

A prompt is a message template the **user** picks: the host lists it (usually as a slash command
or menu item) and inserts its messages into the conversation as if the user had typed them. That
makes prompts useful for one-click recipes, but it also limits them:

- Every client has to build its own prompts UI. Many never do, or show prompts only in some
  surfaces, so a prompt that works in one client is invisible in another.
- The model cannot discover a prompt on its own. It only exists once a person picks it.
- A prompt cannot carry state, files or versions. Changing it means redeploying the server.
- Nothing composes: a prompt cannot call another prompt, and its output is just text.

A skill served over MCP (step 10) is a resource (`skill://…`) holding instructions the model
reads **when the task matches**. The server lists skills in a tool result or in its instructions,
the model loads the one it needs, and the host needs no special UI. That is why skills travel
across clients, can be versioned, can be per-company, and have largely taken over the job prompts
were meant for. This step keeps one small prompt so the primitive is learned; reusable know-how
belongs in step 10's skills.

## Tool, resource or prompt?

The rule of thumb: **the model picks tools, the app or user picks resources, the user picks
prompts.** Applied to this server:

| Feature | Primitive | Why |
| --- | --- | --- |
| `create_note`, `delete_note` | tool | Side effects, validated input, confirmation for delete. The model must decide when to act. |
| `list_notes`, `get_note` | tool | The model needs them mid-conversation, with parameters (`limit`, `id`), and reasons over the structured result. |
| `note://{id}` | resource | Read-only data with a stable address that the host or user attaches to context. No side effects, no parameters, and the app decides when to load it. |
| `summarize_notes` | prompt | A user-started recipe with no side effects. The person chooses when to run it; the model should not call it. |

Deliberate duplication: a note can be read through `get_note` **or** `note://{id}`. That is the
point of the step: tools serve the model, resources serve the host's attachment UI, and both read
the same KV data through the same helpers, so there is one source of truth.

What could move later: if summaries grew parameters and became a real server-side job (for
example "summarize every note mentioning an account since a date"), it would be a tool. A written
guide such as "how Stockroom writes account notes" is a skill, not a prompt. Nothing else needs to
move now.

## Testing it yourself

### In Claude

1. Add `https://learn-mcp-step-03.humailafarooq77.workers.dev/mcp` as a custom connector if it is
   not already there, then start a new chat.
2. Create a note: "Remember that I called Ali at Karachi Foods and he wants the price list on
   Friday."
3. Open the attachments/resources control and pick the note (its title, `note://<id>`). Ask "what
   does this say?" and check the answer quotes the note, with no tool call.
4. Open the prompt menu (slash or "+") and run **Summarize notes**, first with no argument and then
   with `tag` = `pricing`. Check that the second one says it will only use matching notes.
5. Ask "summarize my notes about weather" to confirm it says no note matches instead of inventing
   one.

### In ChatGPT

Add the same URL as a custom MCP server in ChatGPT Plugins (developer mode). Ask for a note to be
created and read back, then look for resources and prompts in the UI. In this run ChatGPT exposed
resources (it read a note through its `note://` URI) but not the prompt, so `summarize_notes` was
covered with Claude and the MCP Inspector instead. That is exactly what the submission checklist
allows.

### With the MCP Inspector

```bash
npx -y @modelcontextprotocol/inspector@latest
```

Connect to the live URL with transport **Streamable HTTP**, then:

- **Resources** tab: the notes are listed; pick one and read it.
- **Prompts** tab: `summarize_notes`; run it with and without `tag`.
- **Tools** tab: create and delete a note, then refresh Resources and watch the list change.

The same checks from a terminal:

```bash
npx -y @modelcontextprotocol/inspector@latest --cli \
  --server-url https://learn-mcp-step-03.humailafarooq77.workers.dev/mcp \
  --transport http --method resources/list
```

Swap `--method` for `resources/templates/list`, `prompts/list`, `prompts/get --prompt-name
summarize_notes --prompt-args tag=pricing`, or `resources/read --uri note://<id>`.

## Development environment

- OS: Windows
- Node.js: v24.23.0
- npm: 11.21.3
- Wrangler: 4.170.0
- Coding assistant: OpenCode (the bootcamp's prompts are written for Claude Code; the work here
  followed the same steps)

## Deployment notes

- `wrangler kv namespace create NOTES_STEP03` needed no new OAuth scope this time, and again did
  not edit `wrangler.jsonc` in a non-interactive shell, so the binding was added by hand and
  renamed to `NOTES`.
- `wrangler deploy` succeeded on the first try; the `workers.dev` hostname served immediately.
- Local `wrangler dev` keeps its own KV data under `.wrangler/`, so notes created locally do not
  appear on the deployed server, and vice versa.
- The deployed Worker also answers `GET /mcp` with 405. That is the stateless handler's documented
  behaviour for 2025-era session operations; the 2026-era listen stream is served on the POST
  response, which is why notifications still arrive.

## Client results

All three were run against the step 03 server (`learn-mcp-step-03`). The prompt was tested with
`tag` = `customer`.

### Claude (claude.ai, custom connector) — `claude.png`

Claude took the prompt as an attached text card (`summarize_notes_text`, 5 lines) and ran it:

- It called `list_notes`, then `get_note` twice to check the notes that exist.
- No note mentioned "customer", so it abstained exactly as the prompt asks: "No notes match
  \"customer\". I checked both notes in the workspace, and neither the title nor the body mentions
  it." It then listed the titles that do exist and offered to search for another word such as
  "client".
- That is the no-invention rule working end to end: the host delivered the prompt, the model
  followed its instructions, and it used the notes tools rather than guessing.

### ChatGPT (custom connector) — `chatgpt.png`

The four-step script got through three steps:

1. Created "Karachi Foods" ("Interested in bulk pricing for next month.") and returned its id.
2. Listed all notes, newest first, with a title and date table.
3. Read "Karachi Foods" **through its resource** — "Resource read successful", with the title,
   body and resource id.
4. `summarize_notes` did **not** run. ChatGPT said: "The connected Stockroom Step 03 tools expose
   note creation, listing, reading and deletion, but do not expose the summarize_notes prompt. I
   couldn't execute that prompt through the available connection."

So ChatGPT shows resources but not prompts today. That is the client gap this step's checklist
allows for, and the Inspector below covers the prompt side.

### MCP Inspector — `inspector.png`

The Inspector is connected to `learn-mcp-step-03` and shows the **Prompts** tab with one prompt,
"Summarize notes". Running it with tag `customer` produced the expected message ("Summarize my
notes about \"customer\"", the `list_notes` / `get_note` / `note://<id>` instructions, and "Do not
invent notes or details"). The protocol log shows `RESOURCES/LIST` OK in 655 ms and
`PROMPTS/GET summarize_notes` OK in 162 ms, so both primitives are reachable over the live
endpoint even where a chat client hides them.
