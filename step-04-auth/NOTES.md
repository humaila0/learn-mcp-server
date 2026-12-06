# Step 04 — Adding Authorization with Better Auth and D1

Live `/mcp` URL: https://learn-mcp-step-04.humailafarooq77.workers.dev/mcp

## Status

Phase 2 complete and deployed. Manual Claude and ChatGPT testing, including two-account note isolation, is complete.

## Step 04 resources

- Worker: `learn-mcp-step-04`
- KV namespace: `NOTES_STEP04` (separate from Step 03)
- D1 database: `learn-mcp-step-04-db` (ID is in `wrangler.jsonc`; `0000_better_auth_schema.sql` was already applied remotely, with no pending migrations)

## Phase 1 checks

- `npm run typecheck`: passed (Wrangler types regenerated, `tsc` clean)
- `npm test`: passed (2 test files, 12 tests)

## Phase 2 checks

- `npm run typecheck`: passed
- `npm test`: passed (5 test files, 30 tests)

## Deployment and live checks

- Deployed `learn-mcp-step-04` to `https://learn-mcp-step-04.humailafarooq77.workers.dev` (latest version `31eba15b-f389-4183-a79b-8eeee6c17fbc`).
- Used only the standard workers.dev Worker and the existing D1/KV bindings; no paid add-ons or other services were configured.
- Configured `BETTER_AUTH_SECRET` as a Wrangler secret; its value was not displayed or written to the repository.
- Wrangler confirmed the `NOTES_STEP04` KV and `learn-mcp-step-04-db` D1 bindings.
- OAuth protected-resource metadata, OAuth authorization-server metadata, and OIDC discovery each returned HTTP 200.
- Unauthenticated `/mcp` returned HTTP 401 with the protected-resource metadata challenge; `/api/auth/get-session` returned `null`.
- Claude's exact CIMD URL (`https://claude.ai/oauth/mcp-oauth-client-metadata`) is allowlisted; live authorization initiation returned the expected `/sign-in` continuation.
- Live `/sign-in` with a valid-shaped OAuth continuation returned HTTP 200; `/consent` without a session returned HTTP 303 to sign-in. A same-origin opaque-Origin POST passed CSRF validation and reached credential checking (HTTP 401 for deliberately invalid credentials).
- Live `/sign-in` CSP allows only the Worker origin; `/consent` allows the Worker origin plus exact Claude and ChatGPT callback origins. Each response has one CSP header. Unauthenticated `/mcp` returns HTTP 401.
- No remote migration was run during deployment; the existing D1 migration history had no pending migrations.

## Manual test results

- **Claude:** OAuth sign-in/consent worked; list, create, read and delete note flows passed. Screenshot: `step4-claude-acc-a.png`.
- **ChatGPT account A:** sign-in and note create/list worked. Screenshot: `step4-gpt-acc-a.png`.
- **ChatGPT account B and tenant isolation:** the second account began with no notes from account A and could create/list its own notes. Screenshots: `step4-gpt-acc-b.png` and `isolation-check.png`.
- All four screenshots are valid PNG files in this folder.

## Phase 2 implementation

- Added Better Auth with the D1 Drizzle adapter and generated auth schema migration.
- Added OAuth endpoints, signed JWT validation for `/mcp`, and protected-resource discovery challenges.
- Added `/sign-in` and `/consent` browser routes that preserve Better Auth's signed OAuth continuation, OAuth state and PKCE through consent and token exchange.
- Kept form origin validation strict; opaque `Origin: null` is accepted only when Fetch Metadata confirms a same-origin top-level document navigation. Sign-in CSP allows only the exact Worker origin; consent also allows exact Claude/ChatGPT callback origins for the validated OAuth redirect. Cross-site requests remain rejected.
- Restricted CIMD fetches to the exact Claude and ChatGPT metadata/JWKS endpoints; redirects remain blocked.
- Create a personal company on the user's first session; resolve the token's user and company and re-check membership role from D1 on each MCP request.
- Scope notes by verified company and user; add the admin-only `list_company_members` tool.
- Test OAuth browser sign-up/sign-in/consent and PKCE exchange, OAuth scope enforcement, unauthorized access, user isolation, admin/member permissions, and origin validation.

## Limitations and setup notes

- A local `.dev.vars` exists; keep its secret private and Git-ignored.
- Local Wrangler D1 state exists; inspect migration status with `npx wrangler d1 migrations list learn-mcp-step-04-db --local` before applying anything locally.
- Email verification and password recovery are not configured in this step.
- CIMD fetches are limited to the exact Claude and ChatGPT endpoints. Cloudflare Workers' standard `fetch` does not guarantee DNS pinning, so DNS rebinding cannot be fully ruled out.

## What I changed in Phase 1

- Copied only the Step 03 source, tests and configuration.
- Skipped `node_modules/`, `.wrangler/`, `dist/`, `.dev.vars`, `NOTES.md`, the Step 03 screenshots and the bootcamp README.
- Renamed the package, Worker and MCP server identity to `learn-mcp-step-04`.
- Pointed the notes KV binding at a new Step 04 namespace so Step 03 data is untouched.
- Left the D1 binding for Phase 2, after the database is created.

## Reflection (draft; personalize before submission)

- **What I learned:** MCP protected-resource discovery, authorization-server discovery, signed OAuth state, PKCE, consent and tenant-scoped tool access work together to connect clients safely.
- **What was hard and how I got past it:** Browser Origin and CSP behavior blocked the consent callback. I traced the browser redirect, kept same-origin/Fetch-Metadata checks, and allowed only the exact supported client callback origins.
- **What I will learn next on my own:** I will explore company-member onboarding and verify role changes and tenant isolation with a second member across both clients.
