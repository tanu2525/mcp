import { McpServer } from "@modelcontextprotocol/server";
import { SERVER_INFO } from "../config/env.js";
import type { AuthkeyApi } from "../services/authkey.service.js";
import type { Logger } from "../utils/logger.js";
import { requiredScope } from "../auth/scopes.js";
import { registerConnectionTools } from "./tools/connection.tools.js";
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
  /**
   * OAuth mode only: the scopes of the caller's access token. Unset in single-account
   * mode (STDIO, AUTH_MODE=none), where every tool is available.
   */
  scopes?: readonly string[];
  /** OAuth mode only: the connected customer, for disconnect_authkey. */
  account?: { customerId: string; disconnect(): Promise<void> };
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

  if (deps.scopes) enforceScopes(server, deps.scopes);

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
  if (deps.account) registerConnectionTools(server, deps);

  return server;
}

/**
 * Wraps every tool handler so it refuses to run without its scope. The HTTP layer already
 * answers such calls with 403 insufficient_scope; this is a second, independent check.
 */
function enforceScopes(server: McpServer, granted: readonly string[]): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (
    name: unknown,
    config: unknown,
    handler: unknown,
  ) => {
    const missing = requiredScope(String(name)).filter((s) => !granted.includes(s));
    const guarded = (...args: unknown[]) =>
      missing.length
        ? {
            isError: true,
            content: [
              {
                type: "text",
                text: `This connection was not given permission for this action (needs ${missing.join(", ")}). Reconnect Authkey and allow it. (code: FORBIDDEN)`,
              },
            ],
          }
        : (handler as (...a: unknown[]) => unknown)(...args);
    return register(name, config, guarded);
  };
}
