import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { CountryCode, MobileNumber, maskRecipient, templateVariables } from "../../utils/validation.js";
import type { ToolDeps } from "../server.js";
import { toolError } from "./result.js";
import { ConfirmDuplicate, SendOutput, runGuardedSend } from "./send-guard.js";
import { checkTemplate } from "./template-check.js";


const SendRcsArgs = z.object({
  mobile: MobileNumber,
  country_code: CountryCode,
  template_name: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9 _.-]{1,100}$/, "Template name: letters, digits, spaces, '_', '.' or '-'")
    .describe("RCS template name: the id that get_templates (channel rcs) returns"),
  sender_id: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, "Sender ID: letters, digits, '_' or '-'")
    .optional()
    .describe("Sender (bot) ID of the template, from get_templates. If omitted, it is looked up from the template name."),
  variables: templateVariables(
    ["authkey"],
    "Template variables, keyed by the name inside each [ ] placeholder of the RCS template, without the brackets " +
      "(template 'Hello [name], order [order_id]' -> { \"name\": \"Asha\", \"order_id\": \"ORD-7\" }). " +
      "Every placeholder needs a value. " +
      "Use get_template with channel rcs to see them.",
  ),
  confirm_duplicate: ConfirmDuplicate,
});

export function registerRcsTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "send_rcs",
    {
      title: "Send RCS message",
      description:
        "Send an approved RCS template to ONE number, by template name and sender ID, filling its variables. " +
        "Use get_templates (channel rcs) first: it gives each template's name (id) and sender_id. " +
        "The template is looked up first and every variable is checked against it before anything is sent. " +
        "This sends a real, charged message: confirm the recipient, template and values with the user first. " +
        "'submitted' means accepted by Authkey, not delivered.",
      inputSchema: SendRcsArgs,
      outputSchema: SendOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      let checked;
      try {
        checked = await checkTemplate(
          deps.authkey,
          { channel: "rcs", id: args.template_name, ...(args.sender_id ? { senderId: args.sender_id } : {}) },
          args.variables,
        );
      } catch (error) {
        return toolError("send_rcs", error, deps.logger);
      }
      // findTemplate only returns an RCS template that has exactly one sender.
      const senderId = checked.template.senderId!;
      return runGuardedSend(deps, {
        tool: "send_rcs",
        channel: "rcs",
        recipient: maskRecipient(`${args.country_code}${args.mobile}`),
        confirmDuplicate: args.confirm_duplicate,
        fingerprintPayload: [args.country_code, args.mobile, args.template_name, senderId, args.variables],
        logFields: { template: args.template_name, senderId, variables: Object.keys(args.variables) },
        send: () =>
          deps.authkey.sendRcs({
            mobile: args.mobile,
            countryCode: args.country_code,
            templateName: args.template_name,
            senderId,
            variables: args.variables,
          }),
        template: checked.label,
        ...(checked.preview ? { preview: checked.preview } : {}),
      });
    },
  );
}
