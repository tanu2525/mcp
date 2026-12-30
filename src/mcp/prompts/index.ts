import type { GetPromptResult, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ToolDeps } from "../server.js";

/**
 * Reusable prompts. Each one is a short playbook that tells the model which tools to use,
 * in which order, and the safety rules: confirm before any charged send, never invent
 * recipients, report "submitted" (not "delivered"), and be honest that Authkey offers no
 * per-message delivery status or history API (get_message_report only gives account-wide totals).
 *
 * Prompt arguments are strings (MCP prompt arguments are always strings).
 */

/** Recipients one campaign prompt may cover; each is a separate, charged send. */
export const MAX_CAMPAIGN_RECIPIENTS = 50;

const CHANNELS = ["whatsapp", "sms", "email", "voice", "rcs"] as const;
const Channel = z.enum(CHANNELS);

const SEND_TOOL: Record<(typeof CHANNELS)[number], string> = {
  whatsapp: "send_whatsapp_template",
  sms: "send_sms",
  email: "send_email",
  voice: "send_voice",
  rcs: "send_rcs",
};

const SAFETY = [
  "Rules:",
  "- Every send is charged to the user's Authkey account. Before sending, show the user the exact recipient(s), template and values, and wait for their explicit OK.",
  "- Only use recipients the user gave you. Never guess or add numbers or email addresses.",
  "- A successful send means Authkey SUBMITTED the message, not that it was delivered. Say \"submitted\". Only flash calls have a per-message status; get_message_report gives account-wide totals only.",
  "- If a send fails, report the exact error to the user. Do not retry blindly; the server blocks identical repeats for 2 minutes to prevent double charges.",
].join("\n");

const user = (text: string): GetPromptResult => ({ messages: [{ role: "user", content: { type: "text", text } }] });

const line = (label: string, value: string | undefined) => (value?.trim() ? `${label}: ${value.trim()}\n` : "");

export function registerPrompts(server: McpServer, _deps: ToolDeps): void {
  server.registerPrompt(
    "send_customer_notification",
    {
      title: "Send a customer notification",
      description: "Pick an approved template on the right channel, fill its values and send it to one customer after confirmation.",
      argsSchema: z.object({
        channel: Channel.describe("whatsapp, sms, email, voice or rcs"),
        recipient: z.string().trim().min(3).max(254).describe("Mobile number with country code, or email address for email"),
        purpose: z.string().trim().min(3).max(500).describe("What the notification is about, e.g. 'payment received for invoice 1042'"),
      }),
    },
    ({ channel, recipient, purpose }) =>
      user(
        `Send a ${channel} notification through Authkey.\n` +
          line("Recipient", recipient) +
          line("Purpose", purpose) +
          `\nSteps:\n` +
          `1. Call get_templates with channel "${channel}" and choose the approved template that best fits the purpose. If none fits, tell the user and stop: Authkey only sends approved templates on this channel.\n` +
          `2. Call get_template for that template to see its full text and the values it needs.\n` +
          `3. Fill every value from the purpose above; ask the user for anything you do not know. Do not invent order numbers, amounts or dates.\n` +
          `4. Call get_template again with those values to preview the final message.\n` +
          `5. Show the user the recipient and the preview and ask for confirmation.\n` +
          `6. After they confirm, send it with ${SEND_TOOL[channel]}` +
          (channel === "email" ? " (recipient email in 'email')" : " (split the number into mobile and country_code)") +
          `, and report the log_id.\n\n${SAFETY}`,
      ),
  );

  server.registerPrompt(
    "create_whatsapp_campaign",
    {
      title: "Run a small WhatsApp campaign",
      description: `Send one approved WhatsApp template to a list of up to ${MAX_CAMPAIGN_RECIPIENTS} recipients the user provides, after confirming the whole list.`,
      argsSchema: z.object({
        goal: z.string().trim().min(3).max(500).describe("What the campaign is for, e.g. 'Diwali offer, 20% off until Sunday'"),
        recipients: z
          .string()
          .trim()
          .min(5)
          .max(5000)
          .describe(`Recipient numbers with country code, separated by commas or new lines (max ${MAX_CAMPAIGN_RECIPIENTS})`)
          .refine((v) => splitList(v).length <= MAX_CAMPAIGN_RECIPIENTS, {
            message: `At most ${MAX_CAMPAIGN_RECIPIENTS} recipients per campaign`,
          }),
        template_id: z.string().trim().max(100).optional().describe("WhatsApp template WID, if already chosen"),
      }),
    },
    ({ goal, recipients, template_id }) => {
      const list = splitList(recipients);
      return user(
        `Run a WhatsApp campaign through Authkey for ${list.length} recipient(s).\n` +
          line("Goal", goal) +
          line("Template", template_id) +
          `Recipients:\n${list.map((r, i) => `${i + 1}. ${r}`).join("\n")}\n\n` +
          `Steps:\n` +
          `1. ${template_id ? `Call get_template with channel "whatsapp" and template_id "${template_id}".` : `Call get_templates with channel "whatsapp" and pick the approved template that fits the goal; then call get_template for it.`} Marketing messages need an approved MARKETING template.\n` +
          `2. Decide the body values. If they are the same for everyone, preview once with get_template; if they differ per person, ask the user for each person's values.\n` +
          `3. Check each number: country code + mobile, digits only. List any you cannot read and ask the user; drop duplicates.\n` +
          `4. Call check_balance and show it.\n` +
          `5. Show the user: the template, the preview, the final numbered list of recipients and the count. Each recipient is one charged message. Ask for explicit confirmation of the whole list.\n` +
          `6. After confirmation, call create_whatsapp_campaign once per country code, with all of its recipients, each with their own body_values, and confirmed: true. If it fails, stop and show the user the error; do not resend.\n` +
          `7. Finish with the number of recipients submitted and the log_id or error of each campaign. Then call check_balance again.\n\n${SAFETY}\n` +
          `- Do not send to anyone outside the numbered list above.`,
      );
    },
  );

  server.registerPrompt(
    "send_order_confirmation",
    {
      title: "Send an order confirmation",
      description: "Confirm an order to one customer with an approved template (WhatsApp by default).",
      argsSchema: z.object({
        customer_name: z.string().trim().min(1).max(100),
        order_id: z.string().trim().min(1).max(100),
        recipient: z.string().trim().min(3).max(254).describe("Mobile number with country code, or email address for email"),
        channel: Channel.optional().describe("Default: whatsapp"),
        order_details: z.string().trim().max(1000).optional().describe("Amount, items, delivery date... if the template needs them"),
      }),
    },
    ({ customer_name, order_id, recipient, channel, order_details }) => {
      const ch = channel ?? "whatsapp";
      return user(
        `Send an order confirmation through Authkey on ${ch}.\n` +
          line("Customer", customer_name) +
          line("Order ID", order_id) +
          line("Recipient", recipient) +
          line("Order details", order_details) +
          `\nSteps:\n` +
          `1. Call get_templates with channel "${ch}" and search "order" (or "confirm"); pick the approved order-confirmation template. If there is none, tell the user and stop.\n` +
          `2. Call get_template for it and map the values: customer name, order ID and any details above. Ask the user for any value that is missing; never make one up.\n` +
          `3. Preview with get_template (values filled), show the user the recipient and preview, and ask for confirmation.\n` +
          `4. After they confirm, send with ${SEND_TOOL[ch]} and report the log_id.\n\n${SAFETY}`,
      );
    },
  );

  server.registerPrompt(
    "analyze_delivery_failures",
    {
      title: "Find out why messages are failing",
      description: "Diagnose failed or missing messages with the checks the Authkey API allows (balance, credentials, templates, numbers).",
      argsSchema: z.object({
        channel: Channel.optional().describe("Channel with the problem, if known"),
        failure_details: z
          .string()
          .trim()
          .max(4000)
          .optional()
          .describe("Error messages, log IDs, numbers or a dashboard export the user pasted"),
      }),
    },
    ({ channel, failure_details }) =>
      user(
        `Help me find out why Authkey messages are failing${channel ? ` on ${channel}` : ""}.\n` +
          line("What the user reported", failure_details) +
          `\nImportant: the Authkey API has no per-message delivery status or history here, only account-wide totals (get_message_report for whatsapp, sms and rcs), so you cannot look up one past message. ` +
          `Say so plainly, and work only from the checks below and what the user provides. Do not claim to know delivery results you have not seen.\n\n` +
          `Checks, in order:\n` +
          `1. validate_authkey_credentials: is the account key accepted?\n` +
          `2. check_balance: is there enough balance? A low or zero balance stops all sends.\n` +
          `3. Templates: for each template involved, call get_template${channel ? ` (channel "${channel}")` : ""}. Is it found, is its status approved, and are all its values being filled? A template ID from another channel, a rejected/pending template, or a missing variable makes Authkey refuse the send.\n` +
          `4. Numbers: are they digits only, with the right country code, and the mobile number without the country code? For WhatsApp free-form messages, was the customer's last message within 24 hours?\n` +
          `5. Errors the user pasted: explain each one in plain words and match it to a cause above.\n` +
          `6. For flash calls only: get_flash_call_status with the log_id gives the status Authkey reports.\n` +
          `7. For whatsapp, sms or rcs: get_message_report for the affected dates shows how many messages failed overall.\n\n` +
          `Finish with: likely cause(s), what to fix, and what can only be checked in the Authkey dashboard (per-message delivery reports). Do not send any test message unless the user asks for one and confirms the recipient.`,
      ),
  );

  server.registerPrompt(
    "prepare_customer_followup",
    {
      title: "Prepare a customer follow-up",
      description: "Draft a follow-up for one customer using an approved template, and send it only after the user approves it.",
      argsSchema: z.object({
        customer_name: z.string().trim().min(1).max(100),
        context: z.string().trim().min(3).max(2000).describe("What happened so far, e.g. 'asked about pricing on Monday, no reply since'"),
        channel: Channel.optional().describe("Preferred channel; default: pick the best fit"),
        recipient: z.string().trim().max(254).optional().describe("Mobile number with country code, or email address"),
      }),
    },
    ({ customer_name, context, channel, recipient }) =>
      user(
        `Prepare a follow-up for a customer through Authkey.\n` +
          line("Customer", customer_name) +
          line("Context", context) +
          line("Preferred channel", channel) +
          line("Recipient", recipient) +
          `\nSteps:\n` +
          `1. Suggest the follow-up in one or two sentences, based on the context.\n` +
          `2. ${channel ? `Call get_templates with channel "${channel}"` : "Choose a channel (WhatsApp for a quick nudge, email for detail) and call get_templates for it"}; pick the approved template closest to the suggested follow-up. Authkey only sends approved templates (free-form WhatsApp only within 24 hours of the customer's last message, with send_whatsapp).\n` +
          `3. Call get_template, fill its values from the context, and preview the final message.\n` +
          `4. ${recipient ? "Show the user the recipient and preview" : "Ask the user for the recipient, then show the recipient and preview"} and ask whether to send it now. This is a draft until they say yes.\n` +
          `5. Only after a clear yes, send with the matching send tool and report the log_id.\n\n${SAFETY}`,
      ),
  );
}

function splitList(value: string): string[] {
  return [...new Set(value.split(/[\n,;]+/).map((v) => v.trim()).filter(Boolean))];
}
