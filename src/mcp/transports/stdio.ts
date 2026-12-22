import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import type { Logger } from "../../utils/logger.js";
import { createMcpServer } from "../server.js";

/**
 * Serves MCP over STDIO for local development and desktop clients.
 * Never exposed over the network. stdout carries JSON-RPC only; all logs go to stderr.
 */
export function startStdioServer(logger: Logger): StdioServerHandle {
  return serveStdio(() => createMcpServer({ transport: "stdio", logger }), {
    onerror: (error) => logger.error("stdio_error", { error }),
  });
}
