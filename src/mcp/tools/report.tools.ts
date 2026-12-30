import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { REPORT_CHANNELS } from "../../services/authkey.service.js";
import type { ToolDeps } from "../server.js";
import { toolError, toolSuccess } from "./result.js";
import { CHANNEL_NAME } from "./template-check.js";

/**
 * Account-wide message reports, from the endpoints the Authkey console uses. They take the
 * console user_id and token instead of the API key (AUTHKEY_CONSOLE_USER_ID / _TOKEN).
 */

const MAX_ROWS = 100;

const ReportArgs = z
  .object({
    channel: z.enum(REPORT_CHANNELS),
    date_from: z.iso.date().describe("First day, YYYY-MM-DD"),
    date_to: z.iso.date().describe("Last day, YYYY-MM-DD (same as date_from for one day)"),
  })
  .refine((a) => a.date_from <= a.date_to, { path: ["date_to"], message: "date_to must not be before date_from" });

const ReportOutput = z.object({
  channel: z.string(),
  date_from: z.string(),
  date_to: z.string(),
  totals: z.record(z.string(), z.number()).describe("Message counts by status, as Authkey names them; empty if it gave none"),
  total_rows: z.number(),
  rows: z
    .array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])))
    .describe(`Detail rows as Authkey returned them (first ${MAX_ROWS})`),
});

export function registerReportTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "get_message_report",
    {
      title: "Get message report",
      description:
        "Get the delivery summary of a channel (whatsapp, sms or rcs) for a date range, e.g. total, sent, delivered, read and " +
        "failed. Account-wide totals: it cannot tell whether one particular message was delivered. Read-only and free.",
      inputSchema: ReportArgs,
      outputSchema: ReportOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ channel, date_from, date_to }) => {
      try {
        const report = await deps.authkey.getMessageReport({ channel, dateFrom: date_from, dateTo: date_to });
        const rows = report.rows.slice(0, MAX_ROWS);
        const totals = Object.entries(report.totals).map(([k, v]) => `${k} ${v}`).join(", ");
        const shown = report.rows.length > MAX_ROWS ? ` (first ${MAX_ROWS} shown)` : "";
        const summary = totals || (rows.length ? `${report.rows.length} row(s)${shown}` : "no data");
        const lines = rows.map((r) => `\n- ${JSON.stringify(r)}`).join("");
        return toolSuccess(`${CHANNEL_NAME[channel]} report from ${date_from} to ${date_to}: ${summary}.${lines}`, {
          channel,
          date_from,
          date_to,
          totals: report.totals,
          total_rows: report.rows.length,
          rows,
        });
      } catch (error) {
        return toolError("get_message_report", error, deps.logger);
      }
    },
  );
}
