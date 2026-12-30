import { ResourceTemplate, type McpServer, type ReadResourceResult } from "@modelcontextprotocol/server";
import { TEMPLATE_CHANNELS, type TemplateChannel } from "../../services/authkey.service.js";
import { AppError, toPublicError } from "../../utils/errors.js";
import type { ToolDeps } from "../server.js";
import { templateInputs } from "../tools/template-check.js";

/**
 * Read-only resources for the connected Authkey account. Like the tools, they use only
 * the current customer's Authkey client (deps.authkey), so a customer sees only their
 * own data. They need the authkey:read scope (checked by the caller of this module).
 *
 * Not offered: message history (no Authkey API) and reports (use the get_message_report tool).
 */

const JSON_TYPE = "application/json";
const MAX_TEMPLATES = 200;
const MAX_BODY = 1000;

export function registerAccountResources(server: McpServer, deps: ToolDeps): void {
  const read = async (uri: URL, name: string, load: () => Promise<unknown>): Promise<ReadResourceResult> => {
    try {
      return { contents: [{ uri: uri.href, mimeType: JSON_TYPE, text: JSON.stringify(await load(), null, 2) }] };
    } catch (error) {
      const pub = toPublicError(error);
      deps.logger.warn("resource_failed", { resource: name, code: pub.code, error });
      // The SDK turns this into a JSON-RPC error; only the safe public message is used.
      throw new Error(`${pub.message} (code: ${pub.code})`);
    }
  };

  server.registerResource(
    "account-balance",
    "authkey://account/balance",
    {
      title: "Authkey balance",
      description: "Current balance and currency of the connected Authkey account.",
      mimeType: JSON_TYPE,
    },
    (uri) =>
      read(uri, "account-balance", async () => {
        const { balance, currency } = await deps.authkey.getAccount();
        return { balance, currency };
      }),
  );

  server.registerResource(
    "account-profile",
    "authkey://account/profile",
    {
      title: "Authkey account profile",
      description: "Email, balance and currency of the connected Authkey account (everything Authkey reports for it).",
      mimeType: JSON_TYPE,
    },
    (uri) =>
      read(uri, "account-profile", async () => {
        const account = await deps.authkey.getAccount();
        return { email: account.email ?? null, balance: account.balance, currency: account.currency };
      }),
  );

  server.registerResource(
    "templates",
    new ResourceTemplate("authkey://templates/{channel}", {
      list: async () => ({
        resources: TEMPLATE_CHANNELS.map((channel) => ({
          uri: `authkey://templates/${channel}`,
          name: `${channel}-templates`,
          title: `${label(channel)} templates`,
          description: `Approved ${label(channel)} templates of the connected Authkey account, with the values each one needs.`,
          mimeType: JSON_TYPE,
        })),
      }),
      complete: { channel: (value) => TEMPLATE_CHANNELS.filter((c) => c.startsWith(value)) },
    }),
    {
      title: "Authkey templates by channel",
      description: "Templates of one channel (whatsapp, sms, email, voice or rcs): ID, name, text, variables, required values.",
      mimeType: JSON_TYPE,
    },
    (uri, variables) => {
      const channel = String(variables.channel) as TemplateChannel;
      return read(uri, "templates", async () => {
        if (!TEMPLATE_CHANNELS.includes(channel)) {
          throw new AppError("VALIDATION_ERROR", `Unknown channel "${channel}". Use one of: ${TEMPLATE_CHANNELS.join(", ")}.`);
        }
        const all = await deps.authkey.listTemplates(channel);
        return {
          channel,
          total: all.length,
          returned: Math.min(all.length, MAX_TEMPLATES),
          templates: all.slice(0, MAX_TEMPLATES).map((t) => {
            const inputs = templateInputs(channel, t);
            return {
              id: t.id,
              name: t.name,
              ...(t.body ? { body: t.body.length > MAX_BODY ? `${t.body.slice(0, MAX_BODY)}… (use get_template for the full text)` : t.body } : {}),
              variables: t.variables,
              required_values: inputs.required,
              ...(inputs.isOtp ? { otp_template: true } : {}),
              ...(t.senderId ? { sender_id: t.senderId } : {}),
              ...(t.senderName ? { sender_name: t.senderName } : {}),
              ...(t.status ? { status: t.status } : {}),
            };
          }),
        };
      });
    },
  );
}

function label(channel: TemplateChannel): string {
  return { sms: "SMS", whatsapp: "WhatsApp", email: "Email", voice: "Voice", rcs: "RCS" }[channel];
}
