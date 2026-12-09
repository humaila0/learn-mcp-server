import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Caller } from "./identity";
import {
  BUSINESS_QUESTIONS,
  COMPARE_QUESTIONS,
  SUMMARY_GROUPS,
  ToolError,
  answerBusinessQuestion,
  compareDesigns,
  createOrder,
  describeSchema,
  getSalesSummary,
  isValidDateString,
  listOrders,
  type Row,
} from "./db/sales";

/**
 * Tool definitions are prompts. The model never reads this file, it only sees
 * the name, title, description, schemas and annotations below, so every string
 * here is written for the model to choose and fill in the right tool.
 *
 * All the sales tools except create_order are read-only and take no SQL: the
 * company comes from the verified sign-in, and every query is a fixed
 * statement in db/sales. create_order writes, but only ever into the
 * caller's own company, in one transaction, with no price in its input.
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

/** A date input: YYYY-MM-DD shape *and* a real calendar day (2026-02-30 fails). */
function dateField(label: string) {
  return z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, `${label} must look like 2026-03-01`)
    .refine(isValidDateString, `${label} must be a real calendar date`)
    .describe(`${label}: an inclusive date in YYYY-MM-DD form, for example 2026-03-01.`);
}

const orderRowSchema = z.object({
  order_no: z.string(),
  sale_date: z.string(),
  customer: z.string(),
  lines: z.number().int(),
  total: z.string(),
});

const orderListSchema = z.object({
  orders: z.array(orderRowSchema),
  nextCursor: z.string().nullable(),
  rowCount: z.number().int(),
});

const summarySchema = z.object({
  groupBy: z.enum(SUMMARY_GROUPS),
  columns: z.array(z.string()),
  rows: z.array(rowSchema),
  rowCount: z.number().int(),
  totals: z.object({
    revenue: z.string(),
    units: z.number().int(),
    orders: z.number().int(),
  }),
});

const createdOrderSchema = z.object({
  order_no: z.string(),
  sale_date: z.string(),
  customer_email: z.string(),
  total: z.string(),
  items: z.array(
    z.object({
      product_name: z.string(),
      quantity: z.number().int(),
      unit_price: z.string(),
    }),
  ),
});

/**
 * One error shape for every tool: a business-rule failure keeps its code on
 * the front (`PRODUCT_NOT_FOUND: ...`) so the model can react to it, and a
 * database failure is credential-stripped by safeMessage before it is shown.
 */
function toolFailure(prefix: string, err: unknown): {
  isError: true;
  content: [{ type: "text"; text: string }];
} {
  if (err instanceof ToolError) {
    return { isError: true, content: [{ type: "text", text: `${err.code}: ${err.message}` }] };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text", text: `${prefix}: ${message}` }] };
}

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

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists this company's orders, newest first, one page at a time: order number, sale date, customer, line count and total. Filter by date range, customer (case-insensitive name part or exact email) or product (case-insensitive name part — only orders containing a matching product are returned). To continue, pass back the nextCursor from the previous page; omit it for the first page. Use it whenever the user wants to page through, browse or search orders. The company comes from your sign-in, so only your own orders can ever appear.",
      inputSchema: z.object({
        date_from: dateField("date_from")
          .optional()
          .describe("First sale date to include (inclusive)."),
        date_to: dateField("date_to")
          .optional()
          .describe("Last sale date to include (inclusive)."),
        customer: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("Customer name (a case-insensitive part is enough) or an exact email address."),
        product: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("Product name (case-insensitive part); only orders containing a match are returned."),
        page_size: z
          .number()
          .int()
          .min(1)
          .max(25)
          .optional()
          .describe("Orders per page, 1 to 25 (default 10). Keep it small: the rows reach your context."),
        cursor: z
          .string()
          .min(1)
          .max(512)
          .optional()
          .describe("Opaque cursor copied from the previous page's nextCursor. Omit it on the first page."),
      }),
      outputSchema: orderListSchema,
      annotations: { title: "List orders", ...READ_ONLY },
    },
    async ({ date_from, date_to, customer, product, page_size, cursor }) => {
      try {
        const page = await listOrders(caller.orgId, {
          dateFrom: date_from,
          dateTo: date_to,
          customer,
          product,
          pageSize: page_size,
          cursor,
        });
        const columns =
          page.orders.length > 0
            ? Object.keys(page.orders[0])
            : ["order_no", "sale_date", "customer", "lines", "total"];

        return {
          content: [
            {
              type: "text",
              text:
                page.orders.length === 0
                  ? "0 order(s) for this company with those filters."
                  : [
                      `${page.orders.length} order(s), newest first` +
                        (page.nextCursor
                          ? "; pass nextCursor back to continue with the next page."
                          : "; this is the last page."),
                      ...renderRows(columns, page.orders),
                    ].join("\n"),
            },
          ],
          structuredContent: { ...page, rowCount: page.orders.length },
        };
      } catch (err) {
        return toolFailure("Could not list orders", err);
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get the sales summary",
      description:
        "Totals for this company's sales grouped by month, product or customer: revenue, units and order counts per group, plus the overall totals for the period. Optional from/to dates bound the period (YYYY-MM-DD). Use it for 'how did we do in <period>', 'revenue by month', 'which product earned most' or 'top customers by revenue'. For a named question with a fixed answer, prefer answer_business_question; this tool is for grouped totals over a chosen period.",
      inputSchema: z.object({
        group_by: z
          .enum(SUMMARY_GROUPS)
          .describe("How to group the totals: month, product or customer."),
        date_from: dateField("date_from")
          .optional()
          .describe("First sale date to include (inclusive)."),
        date_to: dateField("date_to")
          .optional()
          .describe("Last sale date to include (inclusive)."),
      }),
      outputSchema: summarySchema,
      annotations: { title: "Get the sales summary", ...READ_ONLY },
    },
    async ({ group_by, date_from, date_to }) => {
      try {
        const summary = await getSalesSummary(caller.orgId, group_by, date_from, date_to);
        return {
          content: [
            {
              type: "text",
              text: [
                summary.rows.length === 0
                  ? `No sales for this company in that period, grouped by ${group_by}.`
                  : `${summary.rows.length} group(s) by ${group_by}:`,
                ...renderRows(summary.columns, summary.rows),
                `Totals: revenue=${summary.totals.revenue}, units=${summary.totals.units}, orders=${summary.totals.orders}.`,
              ].join("\n"),
            },
          ],
          structuredContent: { ...summary, rowCount: summary.rows.length },
        };
      } catch (err) {
        return toolFailure("Could not build the sales summary", err);
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Creates one order for this company in a single transaction: the order header plus one line per product. The customer must already exist (give customer_email) and each line names a product by product_name or by product_id with a quantity. The current catalog price is copied into every line as unit_price — the tool never accepts a price from you. Returns the new order number, its lines and the total; nothing is written when validation fails. Failures arrive as a code: CUSTOMER_NOT_FOUND, PRODUCT_NOT_FOUND, DUPLICATE_ITEM or ORDER_NO_CONFLICT.",
      inputSchema: z.object({
        customer_email: z
          .string()
          .min(3)
          .max(254)
          .regex(/^[^\s@]+@[^\s@]+$/, "customer_email must be a plain email address, like name@example.com")
          .describe("Email address of an existing customer of this company."),
        sale_date: dateField("sale_date")
          .optional()
          .describe("Date the order is placed on (YYYY-MM-DD). Defaults to today."),
        items: z
          .array(
            z.object({
              product_name: z
                .string()
                .min(1)
                .max(200)
                .optional()
                .describe("Exact product name from this company's catalog."),
              product_id: z
                .string()
                .regex(
                  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
                  "product_id must be a UUID",
                )
                .optional()
                .describe("Product UUID, as an alternative to product_name."),
              quantity: z
                .number()
                .int()
                .min(1)
                .max(1000)
                .describe("How many units of this product to order, 1 to 1000."),
            }),
          )
          .min(1)
          .max(50)
          .refine(
            (items) => items.every((item) => (item.product_name ? 1 : 0) + (item.product_id ? 1 : 0) === 1),
            "each item needs exactly one of product_name or product_id",
          )
          .describe("One line per product, 1 to 50 lines."),
      }),
      outputSchema: createdOrderSchema,
      annotations: {
        title: "Create an order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer_email, sale_date, items }) => {
      try {
        const created = await createOrder(caller.orgId, {
          customerEmail: customer_email,
          saleDate: sale_date,
          items: items.map((item) => ({
            productId: item.product_id,
            productName: item.product_name,
            quantity: item.quantity,
          })),
        });

        return {
          content: [
            {
              type: "text",
              text: [
                `Order ${created.order_no} created on ${created.sale_date} for ${created.customer_email}, total ${created.total}.`,
                ...created.items.map(
                  (item) => `- ${item.product_name}: ${item.quantity} × ${item.unit_price}`,
                ),
              ].join("\n"),
            },
          ],
          structuredContent: created,
        };
      } catch (err) {
        return toolFailure("Could not create the order", err);
      }
    },
  );
}
