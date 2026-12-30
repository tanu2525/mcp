import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ToolDeps } from "../server.js";
import { toolError, toolSuccess } from "./result.js";

/**
 * OAuth mode only: signs the calling AI app out (revokes this grant's tokens). It does not
 * delete the stored key or touch other apps: any token, whatever its scopes, can reach this
 * tool (including through a prompt injection), so it may only end its own connection.
 * Deleting the key and signing out every app is done on the /disconnect web page, which
 * asks for the API key and email.
 */
export function registerConnectionTools(server: McpServer, deps: ToolDeps): void {
  const account = deps.account;
  if (!account) return;
  server.registerTool(
    "disconnect_authkey",
    {
      title: "Disconnect Authkey account",
      description:
        "Disconnect THIS AI app from the user's Authkey account (signs it out). Only call this when the user " +
        "explicitly asks to disconnect, and pass confirmed: true after they confirm. Afterwards every Authkey tool " +
        "stops working here until they reconnect. Other connected apps are not affected; the result gives the page " +
        "where the user can remove the account from every app.",
      inputSchema: z.object({
        confirmed: z.literal(true, { message: "Ask the user to confirm, then pass confirmed: true" }),
      }),
      outputSchema: z.object({ status: z.literal("disconnected"), disconnect_all_url: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        await account.disconnect();
        return toolSuccess(
          "This app was disconnected from the Authkey account. To also delete the stored key and sign out every " +
            `other app, the user can open ${account.disconnectAllUrl}`,
          { status: "disconnected" as const, disconnect_all_url: account.disconnectAllUrl },
        );
      } catch (error) {
        return toolError("disconnect_authkey", error, deps.logger);
      }
    },
  );
}
