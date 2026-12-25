import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { SendVoiceInput } from "../../services/authkey.service.js";
import { CountryCode, LogId, MobileNumber, TemplateId, maskRecipient, templateVariables } from "../../utils/validation.js";
import type { ToolDeps } from "../server.js";
import { toolError, toolSuccess } from "./result.js";
import { ConfirmDuplicate, SendOutput, runGuardedSend } from "./send-guard.js";
import { checkTemplate, type CheckedTemplate } from "./template-check.js";

/**
 * Voice tools, as documented by Authkey:
 * - send_voice: approved voice template (GET api.authkey.io/request?vid=...) or custom
 *   text-to-speech (POST authkey.io/restapi/requestjson.php with { voice }).
 * - send_flash_call / get_flash_call_status: missed-call verification
 *   (restapi/flashcall.php and flashcall_status.php). This is the ONLY status endpoint
 *   Authkey documents; there is no status API for regular voice calls.
 */

const SendVoiceArgs = z
  .object({
    mobile: MobileNumber,
    country_code: CountryCode,
    template_id: TemplateId.optional().describe("Approved voice template VID. Give this OR text, not both."),
    variables: templateVariables(
      ["authkey", "mobile", "country_code", "sid", "wid", "vid", "mid", "email"],
      "Only with template_id: variables keyed by the name inside each {#...#} placeholder of the voice template. " +
        "Every placeholder needs a value. Use get_template with channel voice to see them.",
    ),
    text: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .optional()
      .describe("Custom text-to-speech message to read out. Give this OR template_id, not both."),
    confirm_duplicate: ConfirmDuplicate,
  })
  .superRefine((a, ctx) => {
    if (Boolean(a.template_id) === Boolean(a.text)) {
      ctx.addIssue({ code: "custom", path: ["template_id"], message: "Give exactly one of template_id or text" });
    }
    if (a.text && Object.keys(a.variables).length) {
      ctx.addIssue({ code: "custom", path: ["variables"], message: "variables only apply to template_id calls" });
    }
  });

const FlashCallArgs = z.object({
  mobile: MobileNumber.describe(
    "Mobile number without '+' or country code. Authkey's flash call API takes no country code parameter.",
  ),
  confirm_duplicate: ConfirmDuplicate,
});

const FlashStatusOutput = z.object({
  log_id: z.string(),
  status: z.string().describe("Status as reported by Authkey, e.g. 'Submitted'"),
  recipient: z.string().optional().describe("Masked number"),
  caller_id: z.string().optional().describe("Number the missed call came from, if reported"),
  call_start_time: z.string().optional(),
  call_end_time: z.string().optional(),
});

export function registerVoiceTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "send_voice",
    {
      title: "Send voice call",
      description:
        "Place an automated voice call to ONE number, either with an approved voice template (template_id = VID, plus " +
        "its variables) or with custom text read out by text-to-speech (text). " +
        "Templates are looked up first and their variables checked before the call is placed. " +
        "This makes a real, charged call: confirm the number and message with the user first. " +
        "'submitted' means Authkey accepted the request; Authkey offers no status API for voice calls.",
      inputSchema: SendVoiceArgs,
      outputSchema: SendOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      let checked: (CheckedTemplate & { label: string }) | undefined;
      if (args.template_id) {
        try {
          checked = await checkTemplate(deps.authkey, { channel: "voice", id: args.template_id }, args.variables);
        } catch (error) {
          return toolError("send_voice", error, deps.logger);
        }
      }
      const input: SendVoiceInput = args.template_id
        ? { kind: "template", mobile: args.mobile, countryCode: args.country_code, templateId: args.template_id, variables: args.variables }
        : { kind: "tts", mobile: args.mobile, countryCode: args.country_code, text: args.text! };
      return runGuardedSend(deps, {
        tool: "send_voice",
        channel: "voice",
        recipient: maskRecipient(`${args.country_code}${args.mobile}`),
        confirmDuplicate: args.confirm_duplicate,
        fingerprintPayload: input,
        logFields: args.template_id ? { templateId: args.template_id, variables: Object.keys(args.variables) } : { tts: true },
        send: () => deps.authkey.sendVoice(input),
        ...(checked ? { template: checked.label } : {}),
        ...(checked?.preview ? { preview: checked.preview } : {}),
      });
    },
  );

  server.registerTool(
    "send_flash_call",
    {
      title: "Send flash (missed) call",
      description:
        "Give ONE number a flash call: a call that rings briefly and drops, used for missed-call verification. " +
        "Keep the returned log_id and check the result with get_flash_call_status. " +
        "This is charged: confirm the number with the user first.",
      inputSchema: FlashCallArgs,
      outputSchema: SendOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args) =>
      runGuardedSend(deps, {
        tool: "send_flash_call",
        channel: "voice",
        recipient: maskRecipient(args.mobile),
        confirmDuplicate: args.confirm_duplicate,
        fingerprintPayload: [args.mobile],
        send: () => deps.authkey.sendFlashCall({ mobile: args.mobile }),
      }),
  );

  server.registerTool(
    "get_flash_call_status",
    {
      title: "Get flash call status",
      description:
        "Get the status Authkey reports for a flash call sent with send_flash_call, by its log_id. Read-only and free.",
      inputSchema: z.object({ log_id: LogId.describe("log_id returned by send_flash_call") }),
      outputSchema: FlashStatusOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ log_id }) => {
      try {
        const s = await deps.authkey.getFlashCallStatus(log_id);
        const out: z.infer<typeof FlashStatusOutput> = { log_id: s.logId, status: s.status };
        if (s.mobile) out.recipient = maskRecipient(`${s.countryCode ?? ""}${s.mobile}`);
        if (s.callerId) out.caller_id = s.callerId;
        if (s.callStartTime) out.call_start_time = s.callStartTime;
        if (s.callEndTime) out.call_end_time = s.callEndTime;
        return toolSuccess(`Flash call ${log_id}: status "${s.status}" (as reported by Authkey).`, out);
      } catch (error) {
        return toolError("get_flash_call_status", error, deps.logger);
      }
    },
  );
}
