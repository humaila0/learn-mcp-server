import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { setNotifier } from "./notify";
import { registerPrompts } from "./prompts";
import { registerNotesResources } from "./resources";
import { registerTools } from "./tools";

const SERVER_INFO = {
  name: "learn-mcp-step-03",
  version: "0.1.0",
} as const;

/**
 * The handler is created once, when the Worker starts. The factory inside it
 * runs once per HTTP request and builds a fresh McpServer, so no request can
 * see another request's state. Served at /mcp by default.
 */
const handler = createMcpHandler(() => {
  const server = new McpServer(SERVER_INFO);
  // The same notes are reachable all three ways: tools for the model,
  // resources for the host to attach, and a prompt for the user to run.
  registerTools(server);
  registerNotesResources(server);
  registerPrompts(server);
  return server;
});

/**
 * The handler owns the change-event bus. Handing its notifier to the notes
 * tools lets create_note and delete_note announce that the resource list moved,
 * without the tools needing to know anything about HTTP or transports.
 */
setNotifier(handler.notify);

/** Exported so the tests can watch the handler's real notifier. */
export { handler };

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
