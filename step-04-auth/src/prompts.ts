import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * A prompt is a message template the user picks, not something the model calls.
 * This one is deliberately small: it only writes the instructions and leaves
 * the work to the notes tools and resources, so there is one source of truth.
 */
export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize notes",
      description:
        "Summarizes this workspace's notes, or only the notes that match a tag or topic.",
      argsSchema: z.object({
        tag: z
          .string()
          .trim()
          .min(1)
          .max(60)
          .optional()
          .describe(
            "Optional label or topic to focus on, for example 'pricing' or 'Karachi'. Leave it out to summarize every note.",
          ),
      }),
    },
    ({ tag }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: tag
              ? [
                  `Summarize my notes about "${tag}".`,
                  "",
                  `Start with list_notes to see what exists. A note matches if its title or body mentions "${tag}"; read the matches with get_note or by reading their note://<id> resource.`,
                  "",
                  "Give me the main points and any follow-ups or commitments, with dates where they appear. Cite each note by title. If no note matches, say so plainly and list the titles that do exist. Do not invent notes or details.",
                ].join("\n")
              : [
                  "Summarize my notes.",
                  "",
                  "Start with list_notes to see what exists, then read the notes you need with get_note or by reading their note://<id> resource.",
                  "",
                  "Give me the main themes, any follow-ups or commitments (with dates where they appear), and which notes you used. If there are no notes yet, say so instead of inventing any.",
                ].join("\n"),
          },
        },
      ],
    }),
  );
}
