import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { CountryCode, MobileNumber, TemplateId, maskRecipient, templateVariables } from "../../utils/validation.js";
import type { ToolDeps } from "../server.js";
import { toolError } from "./result.js";
import { ConfirmDuplicate, SendOutput, runGuardedSend } from "./send-guard.js";
import { checkTemplate } from "./template-check.js";

/**
 * SMS tools. Authkey documents sending approved (DLT) templates to one number via
 * GET https://api.authkey.io/request?sid=..., with template variables as extra query
 * params. No SMS status or history endpoint is documented, so none is exposed.
 */

/** Query params the send URL already uses; a variable must never override them. */
const SmsVariables = templateVariables(
  ["authkey", "mobile", "country_code", "sid", "wid", "vid", "mid", "email", "sender", "fbN"],
  "Template variables, keyed by the name inside each {#...#} placeholder of the SMS template " +
    "(template 'Dear {#name#}' -> { \"name\": \"Asha\" }). Every placeholder needs a value. " +
    "Use get_template with channel sms to see the template text and its variables.",
  /^fb\d+/i,
);

const SendSmsArgs = z.object({
  mobile: MobileNumber,
  country_code: CountryCode,
  template_id: TemplateId.describe("Approved SMS template SID (from get_templates, channel sms)"),
  variables: SmsVariables,
  confirm_duplicate: ConfirmDuplicate,
});

export function registerSmsTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "send_sms",
    {
      title: "Send SMS",
      description:
        "Send an SMS to ONE mobile number using an approved Authkey SMS template (SID), filling the template's variables. " +
        "The template is looked up first and every variable is checked against it: missing or unknown variables are " +
        "refused before anything is sent. The result includes the filled-in message text. " +
        "For India, the template must be DLT-approved. " +
        "This sends a real message and is charged to the Authkey account: before calling, show the user the recipient, " +
        "template and variable values and get their confirmation. " +
        "A 'submitted' result means Authkey accepted it for sending, not that it was delivered.",
      inputSchema: SendSmsArgs,
      outputSchema: SendOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      let checked;
      try {
        checked = await checkTemplate(deps.authkey, { channel: "sms", id: args.template_id }, args.variables);
      } catch (error) {
        return toolError("send_sms", error, deps.logger);
      }
      return runGuardedSend(deps, {
        tool: "send_sms",
        channel: "sms",
        recipient: maskRecipient(`${args.country_code}${args.mobile}`),
        confirmDuplicate: args.confirm_duplicate,
        fingerprintPayload: [args.country_code, args.mobile, args.template_id, args.variables],
        logFields: { templateId: args.template_id, variables: Object.keys(args.variables) },
        send: () =>
          deps.authkey.sendSms({
            mobile: args.mobile,
            countryCode: args.country_code,
            templateId: args.template_id,
            variables: args.variables,
          }),
        template: checked.label,
        ...(checked.preview ? { preview: checked.preview } : {}),
      });
    },
  );
}
