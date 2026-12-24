import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { TEMPLATE_CHANNELS, type AuthkeyTemplate } from "../../services/authkey.service.js";
import type { ToolDeps } from "../server.js";
import { toolError, toolSuccess } from "./result.js";

/**
 * Template tools. One tool covers every channel, because Authkey serves all of them
 * from the same endpoint (getAllTemplate.php) with the channel in the request body.
 */

const TemplateOutput = z.object({
  id: z.string().describe("Pass this as template_id when sending. For RCS it is the template name."),
  name: z.string(),
  body: z.string().optional().describe("Template text, if Authkey returns it"),
  variables: z.array(z.string()).describe("Placeholders found in the body, e.g. {{1}} or {#name#}"),
  sender_id: z.string().optional().describe("RCS: sender (bot) ID the template belongs to"),
  sender_name: z.string().optional(),
  status: z.string().optional().describe("Approval status, if Authkey returns it"),
  language: z.string().optional(),
  category: z.string().optional(),
});

const GetTemplatesOutput = z.object({
  channel: z.enum(TEMPLATE_CHANNELS),
  total: z.number().int().describe("Templates matching the search"),
  returned: z.number().int().describe("Templates in this response (capped by limit)"),
  templates: z.array(TemplateOutput),
});

const GetTemplatesInput = z.object({
  channel: z.enum(TEMPLATE_CHANNELS).describe("Channel whose templates to list"),
  search: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("Only templates whose name or ID contains this text (case-insensitive)"),
  limit: z.number().int().min(1).max(200).default(50).describe("Maximum templates to return (default 50)"),
  include_body: z.boolean().default(true).describe("Include template text; set false for a compact list"),
});

export function registerTemplateTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "get_templates",
    {
      title: "Get Authkey templates",
      description:
        "List the message templates of the connected Authkey account for one channel: " +
        "whatsapp, sms, email, voice or rcs. Returns each template's ID (use it as template_id when sending), " +
        "name, text and the variables it needs. For RCS, also returns the sender_id each template must be sent from. " +
        "Read-only and free. Use this before sending so you pick an existing template and fill every variable.",
      inputSchema: GetTemplatesInput,
      outputSchema: GetTemplatesOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ channel, search, limit, include_body }) => {
      try {
        const all = await deps.authkey.listTemplates(channel);
        const needle = search?.toLowerCase();
        const matching = needle
          ? all.filter((t) => t.name.toLowerCase().includes(needle) || t.id.toLowerCase().includes(needle))
          : all;
        const templates = matching.slice(0, limit).map((t) => toOutput(t, include_body));

        const text =
          matching.length === 0
            ? `No ${channel} templates found${search ? ` matching "${search}"` : ""}.`
            : `Found ${matching.length} ${channel} template(s)${search ? ` matching "${search}"` : ""}` +
              (templates.length < matching.length ? `; showing the first ${templates.length}` : "") +
              ":\n" +
              templates.map(summaryLine).join("\n");

        return toolSuccess(text, { channel, total: matching.length, returned: templates.length, templates });
      } catch (error) {
        return toolError("get_templates", error, deps.logger);
      }
    },
  );
}

function toOutput(t: AuthkeyTemplate, includeBody: boolean): z.infer<typeof TemplateOutput> {
  const out: z.infer<typeof TemplateOutput> = { id: t.id, name: t.name, variables: t.variables };
  if (includeBody && t.body) out.body = t.body;
  if (t.senderId) out.sender_id = t.senderId;
  if (t.senderName) out.sender_name = t.senderName;
  if (t.status) out.status = t.status;
  if (t.language) out.language = t.language;
  if (t.category) out.category = t.category;
  return out;
}

function summaryLine(t: z.infer<typeof TemplateOutput>): string {
  const parts = [`- ${t.name} (id: ${t.id})`];
  if (t.sender_id) parts.push(`sender: ${t.sender_name ? `${t.sender_name} / ` : ""}${t.sender_id}`);
  if (t.status) parts.push(`status: ${t.status}`);
  if (t.variables.length) parts.push(`variables: ${t.variables.join(", ")}`);
  return parts.join(", ");
}
