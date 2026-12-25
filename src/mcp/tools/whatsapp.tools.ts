import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { WHATSAPP_MESSAGE_TYPES, type WhatsappMessageContent } from "../../services/authkey.service.js";
import { CountryCode, MobileNumber, TemplateId, maskRecipient } from "../../utils/validation.js";
import type { ToolDeps } from "../server.js";
import { toolError } from "./result.js";
import { ConfirmDuplicate, SendOutput, runGuardedSend } from "./send-guard.js";
import { checkTemplate } from "./template-check.js";

/**
 * WhatsApp tools, as documented by Authkey:
 * - send_whatsapp_template: approved template (WID) via restapi/requestjson.php,
 *   text or media header, positional body variables.
 * - send_whatsapp: free-form message via restapi/convjson.php. WhatsApp only allows
 *   these within 24 hours of the customer's last message to the business.
 * Templates are listed by get_templates (channel whatsapp). No WhatsApp status or
 * history endpoint is documented, so none is exposed.
 */

const HttpsUrl = z.url({ protocol: /^https$/, message: "Must be a public https:// URL" });

const SendTemplateArgs = z.object({
  mobile: MobileNumber,
  country_code: CountryCode,
  template_id: TemplateId.describe("Approved WhatsApp template WID (from get_templates, channel whatsapp)"),
  body_values: z
    .array(z.string().min(1, "Variable values cannot be empty").max(1000))
    .max(20)
    .default([])
    .describe(
      "Values for the template body variables in order: the first fills {{1}}, the second {{2}}, and so on. " +
        "Must match the number of variables in the template; this is checked before sending.",
    ),
  header_media_url: HttpsUrl.optional().describe(
    "For media templates only: public https URL of the header image, video or document",
  ),
  header_file_name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("For document headers: file name shown to the recipient, e.g. 'Invoice 1042'"),
  confirm_duplicate: ConfirmDuplicate,
}).refine((a) => !a.header_file_name || a.header_media_url, {
  path: ["header_file_name"],
  message: "header_file_name needs header_media_url",
});

const SendMessageArgs = z
  .object({
    mobile: MobileNumber,
    country_code: CountryCode,
    brand_number: z
      .string()
      .trim()
      .regex(/^\d{8,15}$/, "brand_number must be 8-15 digits with country code and no '+'")
      .describe("The account's WhatsApp business number, with country code and no '+', e.g. 919876543210"),
    message_type: z.enum(WHATSAPP_MESSAGE_TYPES),
    text: z.string().trim().min(1).max(4096).optional().describe("Required for message_type text"),
    media_url: HttpsUrl.optional().describe("Required for image, document, video and audio: public https URL"),
    caption: z.string().trim().min(1).max(1024).optional().describe("Optional caption for image, document, video or audio"),
    latitude: z.number().min(-90).max(90).optional().describe("Required for location"),
    longitude: z.number().min(-180).max(180).optional().describe("Required for location"),
    location_name: z.string().trim().min(1).max(100).optional().describe("Optional place name for location"),
    address: z.string().trim().min(1).max(300).optional().describe("Optional address for location"),
    confirm_duplicate: ConfirmDuplicate,
  })
  .superRefine((a, ctx) => {
    const need = (field: keyof typeof a) => {
      if (a[field] === undefined) ctx.addIssue({ code: "custom", path: [field], message: `${field} is required for message_type ${a.message_type}` });
    };
    if (a.message_type === "text") need("text");
    else if (a.message_type === "location") {
      need("latitude");
      need("longitude");
    } else need("media_url");
  });

function toContent(a: z.infer<typeof SendMessageArgs>): WhatsappMessageContent {
  switch (a.message_type) {
    case "text":
      return { type: "text", text: a.text! };
    case "location": {
      const c: WhatsappMessageContent = { type: "location", latitude: a.latitude!, longitude: a.longitude! };
      if (a.location_name) c.name = a.location_name;
      if (a.address) c.address = a.address;
      return c;
    }
    default: {
      const c: WhatsappMessageContent = { type: a.message_type, mediaUrl: a.media_url! };
      if (a.caption) c.caption = a.caption;
      return c;
    }
  }
}

export function registerWhatsappTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "send_whatsapp_template",
    {
      title: "Send WhatsApp template",
      description:
        "Send an approved WhatsApp template (WID) to ONE number, filling its body variables in order and, for media " +
        "templates, its header image/video/document. Works at any time, unlike free-form messages. " +
        "Use get_template (channel whatsapp) first to see the template text and how many variables it has. " +
        "The template is looked up and the number of values checked before anything is sent. " +
        "This sends a real message and is charged: before calling, show the user the recipient, template and values " +
        "and get their confirmation. 'submitted' means accepted by Authkey, not delivered.",
      inputSchema: SendTemplateArgs,
      outputSchema: SendOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      let checked;
      try {
        checked = await checkTemplate(deps.authkey, { channel: "whatsapp", id: args.template_id }, args.body_values);
      } catch (error) {
        return toolError("send_whatsapp_template", error, deps.logger);
      }
      return runGuardedSend(deps, {
        tool: "send_whatsapp_template",
        channel: "whatsapp",
        recipient: maskRecipient(`${args.country_code}${args.mobile}`),
        confirmDuplicate: args.confirm_duplicate,
        fingerprintPayload: [args.country_code, args.mobile, args.template_id, args.body_values, args.header_media_url ?? null],
        logFields: { templateId: args.template_id, bodyValues: args.body_values.length, media: Boolean(args.header_media_url) },
        send: () =>
          deps.authkey.sendWhatsappTemplate({
            mobile: args.mobile,
            countryCode: args.country_code,
            templateId: args.template_id,
            bodyValues: Object.fromEntries(args.body_values.map((value, i) => [String(i + 1), value])),
            ...(args.header_media_url
              ? { header: { url: args.header_media_url, ...(args.header_file_name ? { fileName: args.header_file_name } : {}) } }
              : {}),
          }),
        template: checked.label,
        ...(checked.preview ? { preview: checked.preview } : {}),
      });
    },
  );

  server.registerTool(
    "send_whatsapp",
    {
      title: "Send WhatsApp message (free-form)",
      description:
        "Send a free-form WhatsApp message (text, image, document, video, audio or location) to ONE number from the " +
        "account's WhatsApp business number. WhatsApp only delivers these within 24 hours of the customer's last " +
        "message to the business; outside that window use send_whatsapp_template instead. " +
        "This sends a real message and may be charged: confirm the recipient and content with the user first. " +
        "'submitted' means accepted by Authkey, not delivered.",
      inputSchema: SendMessageArgs,
      outputSchema: SendOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const content = toContent(args);
      const full = `${args.country_code}${args.mobile}`;
      return runGuardedSend(deps, {
        tool: "send_whatsapp",
        channel: "whatsapp",
        recipient: maskRecipient(full),
        confirmDuplicate: args.confirm_duplicate,
        fingerprintPayload: [full, args.brand_number, content],
        logFields: { messageType: args.message_type },
        send: () => deps.authkey.sendWhatsappMessage({ mobile: full, brandNumber: args.brand_number, content }),
      });
    },
  );
}
