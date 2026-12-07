import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createAuth } from "./auth";
import { handleConsent, handleSignIn } from "./oauth-pages";
import { resolveCaller, type AccessTokenClaims, type Caller } from "./identity";
import { registerTools } from "./tools";

const SERVER_INFO = {
  name: "learn-mcp-step-05",
  version: "0.1.0",
} as const;

/**
 * The handler is created once, when the Worker starts. The factory inside it
 * runs once per HTTP request and builds a fresh McpServer, so no request can
 * see another request's state. Served at /mcp by default.
 *
 * Step 05 replaced the notes tools, resources and prompt with three read-only
 * sales tools; the company in every one of them comes from the verified
 * caller below, never from tool input.
 */
const handler = createMcpHandler(({ authInfo }) => {
  const server = new McpServer(SERVER_INFO);
  const caller = authInfo?.extra?.caller as Caller | undefined;
  if (!caller) throw new Error("Verified caller context is missing");
  registerTools(server, caller);
  return server;
});

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (!env.BETTER_AUTH_SECRET) {
      return Response.json({ error: "Authentication is not configured" }, { status: 503 });
    }

    const url = new URL(request.url);
    const auth = createAuth(env, request);
    if (url.pathname === "/sign-in") return handleSignIn(request, auth);
    if (url.pathname === "/consent") return handleConsent(request, auth);
    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }
    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });

    const origin = url.origin;
    const protectedRequest = requireMcpAuth(
      auth,
      async (authorizedRequest, claims) => {
        const caller = await resolveCaller(env, claims as AccessTokenClaims);
        if (!caller) {
          return new Response(JSON.stringify({ error: "Active company membership required" }), {
            status: 401,
            headers: {
              "content-type": "application/json",
              "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
            },
          });
        }
        const token = authorizedRequest.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
        const scope = typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];
        return handler.fetch(authorizedRequest, {
          authInfo: {
            token,
            clientId: typeof claims.client_id === "string" ? claims.client_id : "unknown",
            scopes: scope,
            resource: new URL(`${origin}/mcp`),
            extra: { caller },
          },
        });
      },
      { resource: `${origin}/mcp`, requiredScopes: ["mcp:access"] },
    );
    return protectedRequest(request);
  },
} satisfies ExportedHandler<Env>;
