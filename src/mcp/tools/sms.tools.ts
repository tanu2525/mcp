import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { CountryCode, MobileNumber, TemplateId, maskRecipient } from "../../utils/validation.js";
import type { ToolDeps } from "../server.js";
import { ConfirmDuplicate, SendOutput, runGuardedSend } from "./send-guard.js";

/**
 * SMS tools. Authkey documents sending approved (DLT) templates to one number via
 * GET https://api.authkey.io/request?sid=..., with template variables as extra query
 * params. No SMS status or history endpoint is documented, so none is exposed.
 */

/** Query params the send URL already uses; a variable must never override them. */
const RESERVED = new Set(["authkey", "mobile", "country_code", "sid", "wid", "vid", "mid", "email", "sender"]);
const isReserved = (name: string) => RESERVED.has(name.toLowerCase()) || /^fb\d+/i.test(name);

const SmsVariables = z
  .record(
    z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/, "Variable names are letters, digits and '_', starting with a letter"),
    z.string().max(500, "A variable value can be at most 500 characters"),
  )
  .default({})
  .refine((vars) => Object.keys(vars).length <= 20, "At most 20 variables")
  .refine((vars) => !Object.keys(vars).some(isReserved), "Variable names cannot be authkey, mobile, country_code, sid, wid, vid, mid, email, sender or fbN")
  .describe(
    "Template variables, keyed by the variable name defined in the SMS template (e.g. { \"var1\": \"John\" }). " +
      "Use get_templates with channel sms to see the template text.",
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
        "For India, the template must be DLT-approved. " +
        "This sends a real message and is charged to the Authkey account: before calling, show the user the recipient, " +
        "template and variable values and get their confirmation. " +
        "A 'submitted' result means Authkey accepted it for sending, not that it was delivered.",
      inputSchema: SendSmsArgs,
      outputSchema: SendOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args) =>
      runGuardedSend(deps, {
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
      }),
  );
}
