import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerTools } from "./tools";

const SERVER_INFO = {
  name: "learn-mcp-step-01",
  version: "0.1.0",
} as const;

/**
 * The handler is created once, when the Worker starts. The factory inside it
 * runs once per HTTP request and builds a fresh McpServer, so no request can
 * see another request's state. Served at /mcp by default.
 */
const handler = createMcpHandler(() => {
  const server = new McpServer(SERVER_INFO);
  registerTools(server);
  return server;
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
