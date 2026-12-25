import { McpServer } from "@modelcontextprotocol/server";
import { SERVER_INFO } from "../config/env.js";
import type { AuthkeyApi } from "../services/authkey.service.js";
import type { Logger } from "../utils/logger.js";
import { registerAccountTools } from "./tools/account.tools.js";
import { registerContactTools } from "./tools/contacts.tools.js";
import { registerEmailTools } from "./tools/email.tools.js";
import { registerOtpTools } from "./tools/otp.tools.js";
import { registerRcsTools } from "./tools/rcs.tools.js";
import { registerSystemTools } from "./tools/system.tools.js";
import { registerSmsTools } from "./tools/sms.tools.js";
import { registerTemplateTools } from "./tools/templates.tools.js";
import { registerVoiceTools } from "./tools/voice.tools.js";
import { registerWhatsappTools } from "./tools/whatsapp.tools.js";

export type TransportKind = "stdio" | "http";

/** Dependencies handed to every tool module. */
export interface ToolDeps {
  transport: TransportKind;
  logger: Logger;
  /** Authkey API bound to the current customer's account. */
  authkey: AuthkeyApi;
}

/** Everything a transport needs to build servers; the transport adds its own kind. */
export type ServerDeps = Omit<ToolDeps, "transport">;

const INSTRUCTIONS =
  "Authkey MCP server: tools for the Authkey communication platform (SMS, WhatsApp, Email, Voice, RCS). " +
  "Messaging tools can incur charges on the customer's Authkey account: confirm recipients and content with the user before sending. " +
  "An API accepting a message means it was submitted, not delivered; check status tools before reporting delivery.";

/**
 * Builds one McpServer instance. Both serving entries call this factory:
 * once per HTTP request (stateless) and once per STDIO connection.
 * Tools, resources and prompts are registered here exactly once.
 */
export function createMcpServer(deps: ToolDeps): McpServer {
  const server = new McpServer(
    { name: SERVER_INFO.name, version: SERVER_INFO.version },
    { instructions: INSTRUCTIONS },
  );

  registerSystemTools(server, deps);
  registerAccountTools(server, deps);
  registerOtpTools(server, deps);
  registerTemplateTools(server, deps);
  registerSmsTools(server, deps);
  registerWhatsappTools(server, deps);
  registerEmailTools(server, deps);
  registerVoiceTools(server, deps);
  registerRcsTools(server, deps);
  registerContactTools(server, deps);

  return server;
}
