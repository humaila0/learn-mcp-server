# Step 01: Hello World — notes

Live MCP endpoint: **https://learn-mcp-step-01.humailafarooq77.workers.dev/mcp**

## What is deployed

- Worker `learn-mcp-step-01` on Cloudflare, serving Streamable HTTP at `/mcp`.
- Stateless `createMcpHandler` from `agents/mcp/server`: the handler is created once, and a
  fresh `McpServer` is built for each request, so no request can see another request's state.
- Tools:
  - `greet` — required `name` (1–80 characters), returns a greeting and structured content.
  - `get_time` — optional IANA `timezone`, defaults to `UTC`, returns `timezone`, `iso` and
    a formatted string; an unknown zone returns a recoverable tool error.
- Deployed 2026-12-02. Version ID `76d405c1-41eb-4638-a64e-677acd280233`.

## Checks run

| Check | Result |
| --- | --- |
| `npm run typecheck` | clean |
| `npm test` | 4/4 passing, including 20 concurrent `greet` calls |
| MCP Inspector against the live URL: `tools/list` | both tools with schemas and annotations |
| Inspector: `greet` | `Hello, Humaila! Welcome to the Stockroom MCP server.` |
| Inspector: `get_time` with `Asia/Karachi` | correct local time, `GMT+5` |
| Inspector: `get_time` with an unknown zone | `isError` with a corrective message |
| Inspector load test: 20 concurrent `greet` calls | 20 ok, 0 errors |
| Claude (claude.ai, custom connector, no auth) | `greet` and `get_time` both called successfully — `claude.png` |
| ChatGPT (custom connector) | Not tested — custom MCP connector unavailable on current plan |

## Development environment

- OS: Windows
- Node.js: v24.23.0
- npm: 11.21.3
- Git: 2.51.0.windows.1
- Wrangler: 4.170.0
- Coding assistant: OpenCode

## Deployment notes

- The account's `workers.dev` subdomain is `humailafarooq77`, so later steps deploy to
  `learn-mcp-step-NN.humailafarooq77.workers.dev`.
- Wrangler login was done with a reduced OAuth scope set: `user:read`, `account:read`,
  `workers_scripts:write`. Later steps need a few more (`workers_kv:write` for step 2,
  `d1:write` for step 4, `queues:write` for step 12, `workers_tail:read` for step 17).
- A brand-new `workers.dev` subdomain needs a minute or two before its certificate is issued;
  until then HTTPS fails the handshake.
