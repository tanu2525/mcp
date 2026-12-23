import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { createMcpServer, type ServerDeps } from "../server.js";

/**
 * Serves MCP over STDIO for local development and desktop clients.
 * Never exposed over the network. stdout carries JSON-RPC only; all logs go to stderr.
 */
export function startStdioServer(deps: ServerDeps): StdioServerHandle {
  return serveStdio(() => createMcpServer({ ...deps, transport: "stdio" }), {
    onerror: (error) => deps.logger.error("stdio_error", { error }),
  });
}
