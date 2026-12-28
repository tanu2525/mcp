import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ToolDeps } from "../server.js";
import { toolError, toolSuccess } from "./result.js";

/**
 * OAuth mode only: lets the customer disconnect their Authkey account from this server.
 * Deletes the stored (encrypted) Authkey key and revokes every token of the customer,
 * in every AI app they connected.
 */
export function registerConnectionTools(server: McpServer, deps: ToolDeps): void {
  const account = deps.account;
  if (!account) return;
  server.registerTool(
    "disconnect_authkey",
    {
      title: "Disconnect Authkey account",
      description:
        "Disconnect the user's Authkey account from this server: deletes the stored Authkey API key and signs out " +
        "every AI app connected with it. Only call this when the user explicitly asks to disconnect, and pass " +
        "confirmed: true after they confirm. Afterwards every Authkey tool stops working until they reconnect.",
      inputSchema: z.object({
        confirmed: z.literal(true, { message: "Ask the user to confirm, then pass confirmed: true" }),
      }),
      outputSchema: z.object({ status: z.literal("disconnected") }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        await account.disconnect();
        return toolSuccess(
          "The Authkey account was disconnected: the stored key was deleted and all connected AI apps were signed out.",
          { status: "disconnected" as const },
        );
      } catch (error) {
        return toolError("disconnect_authkey", error, deps.logger);
      }
    },
  );
}
