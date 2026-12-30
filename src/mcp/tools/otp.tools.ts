import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { OTP_CHANNELS, type SendOtpInput } from "../../services/authkey.service.js";
import { CountryCode, EmailAddress, LogId, MobileNumber, TemplateId, maskRecipient } from "../../utils/validation.js";
import type { ToolDeps } from "../server.js";
import { toolError, toolSuccess } from "./result.js";
import { checkSendLimit } from "./send-guard.js";

const Channel = z
  .enum(OTP_CHANNELS)
  .describe("Channel to deliver the OTP on: sms, whatsapp, voice or email");

const SendOtpArgs = z
  .object({
    channel: Channel,
    template_id: TemplateId.describe(
      "Authkey 2FA template ID for this channel (SMS SID, WhatsApp WID, Voice VID or Email MID). " +
        "The template must contain the {#2fa#} variable.",
    ),
    mobile: MobileNumber.optional().describe("Required for sms, whatsapp and voice. Digits only, no '+' or country code."),
    country_code: CountryCode.optional().describe("Required for sms, whatsapp and voice, e.g. 91"),
    email: EmailAddress.optional().describe("Required for email"),
  })
  .superRefine((args, ctx) => {
    if (args.channel === "email") {
      if (!args.email) ctx.addIssue({ code: "custom", path: ["email"], message: "email is required for the email channel" });
    } else {
      if (!args.mobile) ctx.addIssue({ code: "custom", path: ["mobile"], message: `mobile is required for the ${args.channel} channel` });
      if (!args.country_code) ctx.addIssue({ code: "custom", path: ["country_code"], message: `country_code is required for the ${args.channel} channel` });
    }
  });

const SendOtpOutput = z.object({
  status: z.literal("submitted").describe("Authkey accepted the request. This does NOT confirm delivery."),
  log_id: z.string().describe("Pass this to verify_otp together with the code the user received"),
  channel: Channel,
  recipient: z.string().describe("Masked recipient"),
  message: z.string().describe("Message returned by Authkey"),
});

const VerifyOtpArgs = z.object({
  channel: Channel,
  otp: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{3,10}$/, "OTP must be 3-10 letters or digits")
    .describe("The code the user received and entered"),
  log_id: LogId.describe("log_id returned by send_otp"),
});

const VerifyOtpOutput = z.object({
  valid: z.boolean().describe("true only if Authkey confirmed the OTP is correct and not expired"),
  message: z.string().describe("Message returned by Authkey, e.g. 'Valid OTP' or 'OTP expired.'"),
});

export function registerOtpTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "send_otp",
    {
      title: "Send OTP (2FA)",
      description:
        "Send a one-time password to a user via Authkey 2FA on SMS, WhatsApp, voice call or email. " +
        "Authkey generates the code itself and inserts it into the given 2FA template. " +
        "This sends a real message and is charged to the Authkey account: confirm the recipient and channel with the user first. " +
        "A 'submitted' status means Authkey accepted the request, not that it was delivered. " +
        "Keep the returned log_id: verify_otp needs it. The OTP is valid for 5 minutes.",
      inputSchema: SendOtpArgs,
      outputSchema: SendOtpOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true, // a sent, charged message cannot be recalled
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      const input: SendOtpInput =
        args.channel === "email"
          ? { channel: "email", templateId: args.template_id, email: args.email! }
          : { channel: args.channel, templateId: args.template_id, mobile: args.mobile!, countryCode: args.country_code! };
      const recipient = maskRecipient(input.channel === "email" ? input.email : `${input.countryCode}${input.mobile}`);

      const limited = await checkSendLimit(deps, "send_otp");
      if (limited) return limited;
      try {
        const result = await deps.authkey.sendOtp(input);
        deps.logger.info("otp_submitted", { channel: args.channel, recipient, logId: result.logId });
        return toolSuccess(
          `OTP submitted via ${args.channel} to ${recipient} (log_id ${result.logId}). ` +
            "Submitted means Authkey accepted it; delivery is not confirmed. " +
            "Ask the user for the code they receive, then call verify_otp with this log_id.",
          { status: "submitted" as const, log_id: result.logId, channel: args.channel, recipient, message: result.message },
        );
      } catch (error) {
        return toolError("send_otp", error, deps.logger);
      }
    },
  );

  server.registerTool(
    "verify_otp",
    {
      title: "Verify OTP (2FA)",
      description:
        "Check a one-time password the user entered against an OTP previously sent with send_otp. " +
        "Needs the same channel and the log_id from send_otp. Sends no message and has no cost.",
      inputSchema: VerifyOtpArgs,
      outputSchema: VerifyOtpOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const result = await deps.authkey.verifyOtp({ channel: args.channel, otp: args.otp, logId: args.log_id });
        deps.logger.info("otp_verified", { channel: args.channel, logId: args.log_id, valid: result.valid });
        return toolSuccess(result.valid ? `OTP is valid (${result.message}).` : `OTP is NOT valid: ${result.message}`, {
          valid: result.valid,
          message: result.message,
        });
      } catch (error) {
        return toolError("verify_otp", error, deps.logger);
      }
    },
  );
}
