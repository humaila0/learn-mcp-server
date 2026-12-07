import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Caller } from "./identity";
import {
  BUSINESS_QUESTIONS,
  COMPARE_QUESTIONS,
  answerBusinessQuestion,
  compareDesigns,
  describeSchema,
  type Row,
} from "./db/sales";

/**
 * Tool definitions are prompts. The model never reads this file, it only sees
 * the name, title, description, schemas and annotations below, so every string
 * here is written for the model to choose and fill in the right tool.
 *
 * All three sales tools are read-only and take no SQL: the company comes from
 * the verified sign-in, and the query is picked from a fixed list in db/sales.
 */

/** Hints shared by the read-only tools. */
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/** One result row: money and dates as strings, counts as numbers. */
const rowSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.null()]),
);

const answerSchema = z.object({
  question: z.string(),
  columns: z.array(z.string()),
  rows: z.array(rowSchema),
  rowCount: z.number().int(),
});

const comparisonSchema = z.object({
  question: z.string(),
  flat: z.array(rowSchema),
  normalized: z.array(rowSchema),
  differences: z.array(z.string()),
  anomalies: z.array(z.string()),
});

const schemaTableSchema = z.object({
  name: z.string(),
  purpose: z.string(),
  scope: z.string(),
  rowCount: z.number().int(),
  columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
  keys: z.array(
    z.object({
      name: z.string(),
      kind: z.string(),
      columns: z.array(z.string()),
      references: z
        .object({ table: z.string(), columns: z.array(z.string()) })
        .nullable(),
    }),
  ),
});

const schemaDescriptionSchema = z.object({
  tables: z.array(schemaTableSchema),
  staging: z.array(
    z.object({ name: z.string(), rowCount: z.number().int(), note: z.string() }),
  ),
});

/** Column names of the first row, or [] when the answer has no rows. */
function columnsOf(rows: Row[]): string[] {
  return rows.length > 0 ? Object.keys(rows[0]) : [];
}

/**
 * Cap on rows rendered into the readable text block. Every fixed query is
 * LIMIT-bounded (50 at most) or grouped by month, so this only guards against
 * pathological data; the structured result always carries every row.
 */
const TEXT_ROW_LIMIT = 100;

/**
 * Renders the rows as one `- column=value` line each, so the text block
 * carries the actual values. The model reads this block — a text block with
 * only counts and column names would hide every number from the caller.
 */
function renderRows(columns: string[], rows: Row[]): string[] {
  const shown = rows.slice(0, TEXT_ROW_LIMIT);
  const lines = shown.map(
    (row) => `- ${columns.map((column) => `${column}=${row[column] ?? "null"}`).join(", ")}`,
  );
  if (rows.length > shown.length) {
    lines.push(`... and ${rows.length - shown.length} more row(s), returned in the structured result.`);
  }
  return lines;
}

export function registerTools(server: McpServer, caller: Caller): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description:
        "Describes this company's sales database: the five tables (customers, categories, products, orders, order_items) with every column and its type, the primary, unique and foreign keys, this company's row counts, and the shared staging tables kept for teaching. Use it before explaining the design, how the tables relate, or what a normal form fixed. It returns no rows of business data.",
      inputSchema: z.object({}),
      outputSchema: schemaDescriptionSchema,
      annotations: { title: "Describe the sales schema", ...READ_ONLY },
    },
    async () => {
      const description = await describeSchema(caller.orgId);

      const lines = description.tables.map(
        (table) =>
          `- ${table.name} (${table.rowCount} row(s)): ${table.purpose} ` +
          `Keys: ${table.keys.map((key) => `${key.kind} (${key.columns.join(", ")})`).join("; ") || "none"}.`,
      );
      const stagingLine = description.staging
        .map((table) => `${table.name} ${table.rowCount}`)
        .join(", ");

      return {
        content: [
          {
            type: "text",
            text: [
              `${description.tables.length} table(s) for your company:`,
              ...lines,
              `Staging (shared teaching data): ${stagingLine}.`,
            ].join("\n"),
          },
        ],
        structuredContent: description,
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        `Answers one of ten named business questions from this company's sales data, each a fixed reviewed query: ${BUSINESS_QUESTIONS.join(", ")}. Use it for revenue, rankings, counts and lists about sales — pick the single question closest to what was asked. The server never accepts SQL, and your company comes from your sign-in, so results only ever cover your own rows.`,
      inputSchema: z.object({
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe(
            "Which fixed question to answer. Choose the one closest to what the user asked; there is no free-text SQL.",
          ),
      }),
      outputSchema: answerSchema,
      annotations: { title: "Answer a business question", ...READ_ONLY },
    },
    async ({ question }) => {
      try {
        const { rows } = await answerBusinessQuestion(caller.orgId, question);
        const columns = columnsOf(rows);

        return {
          content: [
            {
              type: "text",
              text:
                rows.length === 0
                  ? `${question}: no rows for this company.`
                  : [
                      `${question}: ${rows.length} row(s), values below.`,
                      ...renderRows(columns, rows),
                    ].join("\n"),
            },
          ],
          structuredContent: { question, columns, rows, rowCount: rows.length },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not answer ${question}: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat and normalized designs",
      description:
        `Runs one question twice — against the original flat spreadsheet (staging.flat_sales, matched to your company's customers by email, because the flat table has no company column) and against the normalized tables — then reports the differences and the anomalies the flat design causes. Use it when the user asks why normalization matters, how the old spreadsheet misbehaves, or whether both designs agree. Questions: ${COMPARE_QUESTIONS.join(", ")}.`,
      inputSchema: z.object({
        question: z
          .enum(COMPARE_QUESTIONS)
          .describe(
            "Which comparison to run: line_counts (row counts and bundle cells), monthly_revenue (do the totals agree?), or top_products (do the rankings agree?).",
          ),
      }),
      outputSchema: comparisonSchema,
      annotations: { title: "Compare the flat and normalized designs", ...READ_ONLY },
    },
    async ({ question }) => {
      try {
        const comparison = await compareDesigns(caller.orgId, question);
        const { flat, normalized, differences, anomalies } = comparison;

        return {
          content: [
            {
              type: "text",
              text: [
                `${question}: flat ${flat.length} row(s), normalized ${normalized.length} row(s).`,
                ...differences.map((line) => `Difference: ${line}`),
                ...anomalies.map((line) => `Anomaly: ${line}`),
              ].join("\n"),
            },
          ],
          structuredContent: comparison,
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not compare designs: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the authenticated company's members and roles. Only a company admin can use this tool; the company is determined from your verified sign-in, never from tool input.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ userId: z.string(), name: z.string(), email: z.string(), role: z.string() })),
      }),
      annotations: { title: "List company members", ...READ_ONLY },
    },
    async () => {
      if (caller.role !== "admin") {
        return {
          isError: true,
          content: [{ type: "text", text: "Forbidden: only a company admin can list members." }],
        };
      }
      const result = await env.DB.prepare(
        "SELECT member.user_id AS userId, user.name AS name, user.email AS email, member.role AS role FROM member JOIN user ON user.id = member.user_id WHERE member.organization_id = ?1 ORDER BY user.name LIMIT 100",
      )
        .bind(caller.orgId)
        .all<{ userId: string; name: string; email: string; role: string }>();
      const members = result.results ?? [];
      return {
        content: [{ type: "text", text: `${members.length} company member(s).` }],
        structuredContent: { members },
      };
    },
  );
}
