import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { TemplateChannel } from "../../services/authkey.service.js";
import { AppError } from "../../utils/errors.js";
import { CountryCode, MobileNumber, TemplateId, maskRecipient, templateVariables } from "../../utils/validation.js";
import type { ToolDeps } from "../server.js";
import { toolError } from "./result.js";
import { ConfirmDuplicate, SendOutput, runGuardedSend } from "./send-guard.js";
import {
  CHANNEL_NAME,
  checkNamedValues,
  checkPositionalValues,
  findTemplate,
  otpTemplateMessage,
  templateInputs,
  templateLabel,
  type CheckedTemplate,
} from "./template-check.js";

/**
 * Campaigns: one approved template to many numbers in one request, through Authkey's
 * documented bulk APIs (API key, so they work for every connected customer):
 * - WhatsApp: restapi/requestjson_v2.0.php, "upto 200 Users" per request.
 * - SMS: restapi/bulksms_json.php (no recipient limit documented; the same cap is used).
 * Every recipient's values are checked against the template before anything is sent.
 */

export const MAX_CAMPAIGN_NUMBERS = 200;

const recipientList = <T extends z.ZodType<{ mobile: string }>>(recipient: T) =>
  z
    .array(recipient)
    .min(1)
    .max(MAX_CAMPAIGN_NUMBERS)
    .refine((v) => new Set(v.map((r) => r.mobile)).size === v.length, "The same number is listed more than once")
    .describe(`1 to ${MAX_CAMPAIGN_NUMBERS} recipients, each number once. Only numbers the user provided.`);

const CampaignCountryCode = CountryCode.describe("Country code of ALL the numbers, without '+', e.g. 91. Use one campaign per country.");
const Confirmed = z
  .literal(true)
  .describe("Set true only after the user has seen the template text, all recipients with their values and the count, and approved them");

const WhatsappCampaignArgs = z
  .object({
    template_id: TemplateId.describe("Approved WhatsApp template WID (from get_templates, channel whatsapp)"),
    country_code: CampaignCountryCode,
    recipients: recipientList(
      z.object({
        mobile: MobileNumber,
        body_values: z
          .array(z.string().min(1, "Variable values cannot be empty").max(1000))
          .max(20)
          .default([])
          .describe("This recipient's template values in order: the first fills {{1}}, the second {{2}}"),
      }),
    ),
    header_media_url: z
      .url({ protocol: /^https$/, message: "Must be a public https:// URL" })
      .optional()
      .describe("For media templates only: public https URL of the header image, video or document, the same for everyone"),
    header_file_name: z.string().trim().min(1).max(100).optional().describe("For document headers: file name shown to the recipients"),
    confirmed: Confirmed,
    confirm_duplicate: ConfirmDuplicate,
  })
  .refine((a) => !a.header_file_name || a.header_media_url, {
    path: ["header_file_name"],
    message: "header_file_name needs header_media_url",
  });

const SmsCampaignArgs = z.object({
  template_id: TemplateId.describe("Approved SMS template SID (from get_templates, channel sms)"),
  sender_id: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,20}$/, "Sender ID: letters, digits, '_' or '-'")
    .describe("Approved SMS sender ID (header) of the template. Ask the user."),
  entity_id: z.string().trim().regex(/^\d{5,30}$/, "Must be digits only").describe("DLT principal entity ID (pe_id). Ask the user."),
  dlt_template_id: z
    .string()
    .trim()
    .regex(/^\d{5,30}$/, "Must be digits only")
    .describe("DLT template ID registered for this template; not the Authkey SID. Ask the user."),
  country_code: CampaignCountryCode,
  recipients: recipientList(
    z.object({
      mobile: MobileNumber,
      variables: templateVariables([], "This recipient's template values, keyed by the name inside each {#...#} placeholder"),
    }),
  ),
  confirmed: Confirmed,
  confirm_duplicate: ConfirmDuplicate,
});

export function registerCampaignTools(server: McpServer, deps: ToolDeps): void {
  const annotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const;
  const rules =
    "It starts IMMEDIATELY and every recipient is one charged message. Before calling, show the user the template text " +
    "(get_template), all recipients with their values and the count, get their OK, then pass confirmed: true. " +
    "Every value is checked against the template before anything is sent. 'submitted' means accepted by Authkey, not delivered.";

  server.registerTool(
    "create_whatsapp_campaign",
    {
      title: "Create WhatsApp campaign",
      description: `Send one approved WhatsApp template to up to ${MAX_CAMPAIGN_NUMBERS} numbers, each with its own values. ${rules}`,
      inputSchema: WhatsappCampaignArgs,
      outputSchema: SendOutput,
      annotations,
    },
    async (args) => {
      let checked;
      try {
        checked = await checkRecipients(deps, "whatsapp", args.template_id, args.recipients, (template, r) =>
          checkPositionalValues(template, r.body_values),
        );
      } catch (error) {
        return toolError("create_whatsapp_campaign", error, deps.logger);
      }
      return runGuardedSend(deps, {
        tool: "create_whatsapp_campaign",
        channel: "whatsapp",
        recipient: recipientLabel(args.country_code, args.recipients),
        units: args.recipients.length,
        confirmDuplicate: args.confirm_duplicate,
        fingerprintPayload: [args.country_code, args.template_id, byNumber(args.recipients), args.header_media_url ?? null],
        logFields: { templateId: args.template_id, recipients: args.recipients.length, media: Boolean(args.header_media_url) },
        send: () =>
          deps.authkey.sendBulkWhatsapp({
            templateId: args.template_id,
            countryCode: args.country_code,
            recipients: args.recipients.map((r) => ({
              mobile: r.mobile,
              bodyValues: Object.fromEntries(r.body_values.map((value, i) => [String(i + 1), value])),
            })),
            ...(args.header_media_url
              ? { header: { url: args.header_media_url, ...(args.header_file_name ? { fileName: args.header_file_name } : {}) } }
              : {}),
          }),
        template: checked.label,
        preview: checked.preview,
      });
    },
  );

  server.registerTool(
    "create_sms_campaign",
    {
      title: "Create SMS campaign",
      description:
        `Send one approved SMS template to up to ${MAX_CAMPAIGN_NUMBERS} numbers, each with its own values. ` +
        `Needs the sender ID, DLT entity ID and DLT template ID: ask the user, never guess them. ${rules}`,
      inputSchema: SmsCampaignArgs,
      outputSchema: SendOutput,
      annotations,
    },
    async (args) => {
      let checked;
      try {
        checked = await checkRecipients(deps, "sms", args.template_id, args.recipients, (template, r) =>
          checkNamedValues("sms", template, r.variables),
        );
      } catch (error) {
        return toolError("create_sms_campaign", error, deps.logger);
      }
      const { texts } = checked;
      return runGuardedSend(deps, {
        tool: "create_sms_campaign",
        channel: "sms",
        recipient: recipientLabel(args.country_code, args.recipients),
        units: args.recipients.length,
        confirmDuplicate: args.confirm_duplicate,
        fingerprintPayload: [args.country_code, args.template_id, args.sender_id, byNumber(args.recipients)],
        logFields: { templateId: args.template_id, senderId: args.sender_id, recipients: args.recipients.length },
        send: () =>
          deps.authkey.sendBulkSms({
            senderId: args.sender_id,
            entityId: args.entity_id,
            dltTemplateId: args.dlt_template_id,
            countryCode: args.country_code,
            messages: args.recipients.map((r, i) => ({ mobile: r.mobile, text: texts[i]! })),
          }),
        template: checked.label,
        preview: checked.preview,
      });
    },
  );
}

/** Looks the template up once and checks every recipient's values. Returns the final text for each. */
async function checkRecipients<R extends { mobile: string }>(
  deps: ToolDeps,
  channel: TemplateChannel,
  id: string,
  recipients: R[],
  check: (template: CheckedTemplate["template"], recipient: R) => CheckedTemplate,
): Promise<{ label: string; texts: string[]; preview: string }> {
  const template = await findTemplate(deps.authkey, { channel, id });
  const inputs = templateInputs(channel, template);
  if (inputs.isOtp) throw new AppError("VALIDATION_ERROR", otpTemplateMessage(channel, template));
  if (!inputs.known) {
    throw new AppError(
      "VALIDATION_ERROR",
      `Authkey did not return the text of ${CHANNEL_NAME[channel]} template ${templateLabel(template)}, so the campaign values cannot be checked. Nothing was sent.`,
    );
  }
  const texts = recipients.map((r, i) => {
    try {
      return check(template, r).preview!;
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      throw new AppError(error.code, `Nothing was sent. Recipient #${i + 1} (${maskRecipient(r.mobile)}): ${error.publicMessage}`);
    }
  });
  return {
    label: templateLabel(template),
    texts,
    preview: new Set(texts).size > 1 ? `${texts[0]} (first of ${texts.length} recipients)` : texts[0]!,
  };
}

const recipientLabel = (countryCode: string, list: Array<{ mobile: string }>) =>
  list.length === 1 ? maskRecipient(`${countryCode}${list[0]!.mobile}`) : `${list.length} recipients`;

/** Same recipients in another order is still the same campaign. */
const byNumber = <R extends { mobile: string }>(list: R[]) => [...list].sort((a, b) => (a.mobile < b.mobile ? -1 : 1));
