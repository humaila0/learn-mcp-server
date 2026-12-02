import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const DEFAULT_TIMEZONE = "UTC";

const greetInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "name must not be empty")
    .max(80, "name must be 80 characters or fewer")
    .describe("The name of the person to greet."),
});

const greetOutputSchema = z.object({
  message: z.string(),
  name: z.string(),
});

const getTimeInputSchema = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      'IANA time zone name, such as "Europe/London" or "America/New_York". Defaults to "UTC" when omitted.',
    ),
});

const getTimeOutputSchema = z.object({
  timezone: z.string(),
  iso: z.string(),
  formatted: z.string(),
});

/**
 * Registers every tool on a fresh McpServer.
 *
 * The stateless handler calls this once per request, so nothing here may keep
 * request data in module scope.
 */
export function registerTools(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet a person",
      description:
        "Returns a friendly greeting that includes the name it was given. Useful for testing that a client can reach this server and call a tool.",
      inputSchema: greetInputSchema,
      outputSchema: greetOutputSchema,
      annotations: {
        title: "Greet a person",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const message = `Hello, ${name}! Welcome to the Stockroom MCP server.`;

      return {
        content: [{ type: "text", text: message }],
        structuredContent: { message, name },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time, optionally in a specific IANA time zone. Defaults to UTC when no time zone is given.",
      inputSchema: getTimeInputSchema,
      outputSchema: getTimeOutputSchema,
      annotations: {
        title: "Get the current time",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? DEFAULT_TIMEZONE;

      try {
        const now = new Date();
        const formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);

        return {
          content: [
            { type: "text", text: `The current time in ${zone} is ${formatted}.` },
          ],
          structuredContent: {
            timezone: zone,
            iso: now.toISOString(),
            formatted,
          },
        };
      } catch (error) {
        // An unknown IANA name makes Intl throw a RangeError. Answer with a
        // tool error so the model can correct the argument and retry.
        if (error instanceof RangeError) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Unknown time zone "${zone}". Use an IANA name such as "Europe/London" or "America/New_York".`,
              },
            ],
          };
        }
        throw error;
      }
    },
  );
}
