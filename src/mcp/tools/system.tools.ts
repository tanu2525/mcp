import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { SERVER_INFO } from "../../config/env.js";
import type { ToolDeps } from "../server.js";

const ServerStatusOutput = z.object({
  server: z.string().describe("MCP server name"),
  version: z.string().describe("MCP server version"),
  status: z.literal("ok"),
  transport: z.enum(["stdio", "http"]).describe("Transport this session is connected over"),
  timestamp: z.string().describe("Server time, ISO 8601"),
});

/**
 * Diagnostic tools. These never touch Authkey and never require an account,
 * so a client can confirm connectivity before any authorization is in place.
 */
export function registerSystemTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "get_server_status",
    {
      title: "Authkey MCP server status",
      description:
        "Check that the Authkey MCP server is reachable and responding. " +
        "Does not contact Authkey and does not need a connected account. " +
        "Use this to verify connectivity; it sends no messages and has no cost.",
      inputSchema: z.object({}),
      outputSchema: ServerStatusOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const output = {
        server: SERVER_INFO.name,
        version: SERVER_INFO.version,
        status: "ok" as const,
        transport: deps.transport,
        timestamp: new Date().toISOString(),
      };
      return {
        content: [{ type: "text", text: `${output.server} v${output.version} is running (${output.transport}).` }],
        structuredContent: output,
      };
    },
  );
}
