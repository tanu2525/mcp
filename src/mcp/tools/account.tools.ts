import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { AppError } from "../../utils/errors.js";
import type { ToolDeps } from "../server.js";
import { toolError, toolSuccess } from "./result.js";

/**
 * Account tools. Authkey documents a single account endpoint (getbalance.php), which
 * reports balance, currency and the account email. All three tools are built on it;
 * there is no separate profile or credential-check endpoint in the Authkey docs.
 */

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const CheckBalanceOutput = z.object({
  balance: z.number().describe("Available account balance"),
  currency: z.string().describe("Currency code of the balance, e.g. INR"),
});

const AccountInfoOutput = z.object({
  email: z.string().optional().describe("Email address registered on the Authkey account, if Authkey reports it"),
  balance: z.number().describe("Available account balance"),
  currency: z.string().describe("Currency code of the balance, e.g. INR"),
});

const ValidateOutput = z.object({
  valid: z.boolean().describe("true if Authkey accepted the account's API key"),
  message: z.string().describe("Explanation of the result"),
});

export function registerAccountTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "check_balance",
    {
      title: "Check Authkey balance",
      description:
        "Get the available balance of the connected Authkey account. " +
        "Read-only: sends no messages and has no cost. " +
        "Use before large sends to confirm the account has enough credit.",
      inputSchema: z.object({}),
      outputSchema: CheckBalanceOutput,
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const { balance, currency } = await deps.authkey.getAccount();
        return toolSuccess(`Authkey balance: ${balance} ${currency}.`, { balance, currency });
      } catch (error) {
        return toolError("check_balance", error, deps.logger);
      }
    },
  );

  server.registerTool(
    "get_account_info",
    {
      title: "Get Authkey account info",
      description:
        "Get the details Authkey reports for the connected account: registered email, balance and currency. " +
        "Authkey has no richer profile API, so plan, sender IDs and limits are not available here. " +
        "Read-only and free.",
      inputSchema: z.object({}),
      outputSchema: AccountInfoOutput,
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const account = await deps.authkey.getAccount();
        const who = account.email ? `Account ${account.email}` : "Account (email not reported)";
        return toolSuccess(`${who}: balance ${account.balance} ${account.currency}.`, { ...account });
      } catch (error) {
        return toolError("get_account_info", error, deps.logger);
      }
    },
  );

  server.registerTool(
    "validate_authkey_credentials",
    {
      title: "Validate Authkey credentials",
      description:
        "Check whether the connected Authkey account's API key is accepted by Authkey. " +
        "Use when tools fail with UNAUTHORIZED, or to confirm a new connection works. " +
        "Read-only and free. Returns valid=false when Authkey rejects the key; " +
        "fails with an error when Authkey cannot be reached, because validity is then unknown.",
      inputSchema: z.object({}),
      outputSchema: ValidateOutput,
      annotations: READ_ONLY,
    },
    async () => {
      try {
        await deps.authkey.getAccount();
        return toolSuccess("The Authkey credentials are valid.", {
          valid: true,
          message: "Authkey accepted the API key.",
        });
      } catch (error) {
        if (error instanceof AppError && error.code === "UNAUTHORIZED") {
          deps.logger.warn("credentials_invalid", { tool: "validate_authkey_credentials" });
          return toolSuccess(`The Authkey credentials are NOT valid: ${error.publicMessage}`, {
            valid: false,
            message: error.publicMessage,
          });
        }
        return toolError("validate_authkey_credentials", error, deps.logger);
      }
    },
  );
}
