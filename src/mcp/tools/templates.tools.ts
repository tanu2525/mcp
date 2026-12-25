import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { TEMPLATE_CHANNELS, type AuthkeyTemplate, type TemplateChannel } from "../../services/authkey.service.js";
import type { ToolDeps } from "../server.js";
import { toolError, toolSuccess } from "./result.js";
import { AppError } from "../../utils/errors.js";
import { checkNamedValues, checkPositionalValues, findTemplate, otpTemplateMessage, render, templateInputs, templateLabel } from "./template-check.js";

/** Template text in list results is cut to this length; get_template returns it whole. */
const LIST_BODY_MAX = 600;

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

const GetTemplateInput = z.object({
  channel: z.enum(TEMPLATE_CHANNELS).describe("Channel of the template"),
  template_id: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("Template ID (WhatsApp WID, SMS SID, email MID, voice VID) or, for RCS, the template name"),
  sender_id: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional()
    .describe("RCS only: the sender ID, needed when the same template name exists for several senders"),
  values: z
    .record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/), z.string().max(1000))
    .optional()
    .describe(
      "Optional: values to preview the message with, keyed by variable name ({ \"name\": \"Asha\" }) or, for " +
        "WhatsApp, by position ({ \"1\": \"Asha\", \"2\": \"ORD-7\" }). Nothing is sent.",
    ),
});

const GetTemplateOutput = TemplateOutput.extend({
  channel: z.enum(TEMPLATE_CHANNELS),
  required_values: z
    .array(z.string())
    .describe("Variable names the user must give values for (for WhatsApp: positions 1, 2, ...)"),
  auto_filled: z.array(z.string()).describe("Placeholders filled without the user, e.g. the OTP code or email username"),
  text_known: z.boolean().describe("False when Authkey did not return the template text, so variables could not be read"),
  how_to_send: z.string().describe("Which tool and parameters send this template"),
  preview: z.string().optional().describe("Template text filled with the given values (only when values were given)"),
  preview_problem: z.string().optional().describe("Why the given values would be refused when sending, if they would"),
});

export function registerTemplateTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "get_template",
    {
      title: "Get one Authkey template",
      description:
        "Show ONE template of the connected Authkey account by channel and template ID: its full text, the variables " +
        "it needs, and which tool sends it. Optionally pass values to preview the filled-in message (nothing is sent). " +
        "Read-only and free. Use it before sending: show the user the template and ask for every required value.",
      inputSchema: GetTemplateInput,
      outputSchema: GetTemplateOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ channel, template_id, sender_id, values }) => {
      try {
        const template = await findTemplate(deps.authkey, {
          channel,
          id: template_id,
          ...(sender_id ? { senderId: sender_id } : {}),
        });
        const inputs = templateInputs(channel, template);
        const out: z.infer<typeof GetTemplateOutput> = {
          ...toOutput(template, true),
          channel,
          required_values: inputs.required,
          auto_filled: inputs.autoFilled,
          text_known: inputs.known,
          how_to_send: howToSend(channel, template, inputs.required, inputs.isOtp),
        };

        if (values && inputs.known) {
          try {
            out.preview =
              channel === "whatsapp" && !inputs.isOtp
                ? checkPositionalValues(template, positional(values)).preview
                : checkNamedValues(channel, template, values, channel === "email" ? { username: values.username ?? "{#username#}" } : {}).preview;
          } catch (error) {
            if (!(error instanceof AppError)) throw error;
            out.preview_problem = error.publicMessage;
            out.preview = render(template.body!, values, channel === "rcs");
          }
        }

        const lines = [`${channel} template ${templateLabel(template)}${template.status ? `, status: ${template.status}` : ""}`];
        if (template.senderId) lines.push(`Sender: ${template.senderName ? `${template.senderName} / ` : ""}${template.senderId}`);
        lines.push(template.body ? `Text:\n${template.body}` : "Authkey did not return this template's text.");
        if (inputs.known) {
          lines.push(inputs.required.length ? `Values needed: ${inputs.required.join(", ")}` : "No values needed.");
        }
        if (inputs.autoFilled.length) lines.push(`Filled automatically: ${inputs.autoFilled.join(", ")}`);
        lines.push(`How to send: ${out.how_to_send}`);
        if (out.preview) lines.push(`Preview:\n${out.preview}`);
        if (out.preview_problem) lines.push(`Problem: ${out.preview_problem}`);
        return toolSuccess(lines.join("\n"), out);
      } catch (error) {
        return toolError("get_template", error, deps.logger);
      }
    },
  );

  server.registerTool(
    "get_templates",
    {
      title: "Get Authkey templates",
      description:
        "List the message templates of the connected Authkey account for one channel: " +
        "whatsapp, sms, email, voice or rcs. Returns each template's ID (use it as template_id when sending), " +
        "name, text and the variables it needs. For RCS, also returns the sender_id each template must be sent from. " +
        "Read-only and free. Use this to find a template; use get_template to see one template in full before sending.",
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
  if (includeBody && t.body) out.body = t.body.length > LIST_BODY_MAX ? `${t.body.slice(0, LIST_BODY_MAX)}… (use get_template for the full text)` : t.body;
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

/** WhatsApp preview values keyed "1", "2"... -> array in order. */
function positional(values: Record<string, string>): string[] {
  return Object.entries(values)
    .filter(([k]) => /^\d+$/.test(k))
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([, v]) => v);
}

function howToSend(channel: TemplateChannel, t: AuthkeyTemplate, required: string[], isOtp: boolean): string {
  if (isOtp) return otpTemplateMessage(channel, t);
  const named = required.length ? `variables { ${required.map((n) => `"${n}": "..."`).join(", ")} }` : "no variables";
  switch (channel) {
    case "sms":
      return `send_sms with template_id "${t.id}" and ${named}`;
    case "voice":
      return `send_voice with template_id "${t.id}" and ${named}`;
    case "email":
      return `send_email with template_id "${t.id}", the recipient's name in name, and ${named}`;
    case "rcs":
      return `send_rcs with template_name "${t.id}"${t.senderId ? `, sender_id "${t.senderId}"` : ""} and ${named}`;
    case "whatsapp":
      return required.length
        ? `send_whatsapp_template with template_id "${t.id}" and body_values [${required.map((n) => `value for {{${n}}}`).join(", ")}] in that order`
        : `send_whatsapp_template with template_id "${t.id}" and no body_values`;
  }
}
