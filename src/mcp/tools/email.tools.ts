import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { EmailAddress, TemplateId, maskRecipient, templateVariables } from "../../utils/validation.js";
import type { ToolDeps } from "../server.js";
import { toolError } from "./result.js";
import { ConfirmDuplicate, SendOutput, runGuardedSend } from "./send-guard.js";
import { checkTemplate } from "./template-check.js";

/**
 * Email tools. Authkey documents sending an approved email template (MID) via
 * POST https://authkey.io/restapi/requestjson.php with { email, mid, username };
 * template variables are top-level fields named after the variable (as the production
 * Zendesk integration sends them). No email status or history endpoint is documented.
 * Free-form emails (custom subject/body/attachments) are not part of the documented API.
 */

const SendEmailArgs = z.object({
  email: EmailAddress,
  template_id: TemplateId.describe("Approved email template MID (from get_templates, channel email)"),
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("Recipient's name, used for the template's username. Defaults to the part of the email before '@'."),
  variables: templateVariables(
    ["email", "mid", "username", "authkey"],
    "Template variables, keyed by the name inside each placeholder of the email template " +
      "(template 'Order {#order_id#}' -> { \"order_id\": \"1042\" }). Every placeholder needs a value, except " +
      "{#username#}, which is filled from 'name'. Use get_template with channel email to see them.",
  ),
  confirm_duplicate: ConfirmDuplicate,
});

export function registerEmailTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "send_email",
    {
      title: "Send email",
      description:
        "Send an approved Authkey email template (MID) to ONE email address, filling its variables. " +
        "The template is looked up first and every variable is checked against it before anything is sent. " +
        "Subject and body come from the template; Authkey's API has no free-form email. " +
        "This sends a real email and is charged: before calling, show the user the recipient, template and values and " +
        "get their confirmation. 'submitted' means accepted by Authkey, not delivered.",
      inputSchema: SendEmailArgs,
      outputSchema: SendOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const email = args.email.trim().toLowerCase();
      const username = args.name ?? email.split("@")[0] ?? email;
      let checked;
      try {
        checked = await checkTemplate(deps.authkey, { channel: "email", id: args.template_id }, args.variables, { username });
      } catch (error) {
        return toolError("send_email", error, deps.logger);
      }
      return runGuardedSend(deps, {
        tool: "send_email",
        channel: "email",
        recipient: maskRecipient(email),
        confirmDuplicate: args.confirm_duplicate,
        fingerprintPayload: [email, args.template_id, username, args.variables],
        logFields: { templateId: args.template_id, variables: Object.keys(args.variables) },
        send: () => deps.authkey.sendEmail({ email, templateId: args.template_id, username, variables: args.variables }),
        template: checked.label,
        ...(checked.preview ? { preview: checked.preview } : {}),
      });
    },
  );
}
