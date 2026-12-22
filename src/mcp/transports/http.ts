import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Express, NextFunction, Request, Response } from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  createMcpHandler,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  type McpHttpHandler,
} from "@modelcontextprotocol/server";
import { MCP_PATH, SERVER_INFO, type Env } from "../../config/env.js";
import type { Logger } from "../../utils/logger.js";
import { createMcpServer } from "../server.js";

export interface HttpApp {
  app: Express;
  mcpHandler: McpHttpHandler;
}

function unique(values: string[]): string[] {
  return [...new Set(values.map((v) => v.toLowerCase()))];
}

/**
 * Builds the Express app serving MCP over Streamable HTTP.
 *
 * The MCP handler is stateless: a fresh McpServer is built per request, so
 * any number of replicas can run behind a load balancer without sticky sessions.
 */
export function createHttpApp(env: Env, logger: Logger): HttpApp {
  const publicHost = new URL(env.PUBLIC_BASE_URL).hostname;

  // DNS-rebinding protection: only these Host / Origin hostnames are accepted.
  // Localhost names are always allowed so container health checks and local tools work.
  const allowedHosts = unique([publicHost, ...env.ALLOWED_HOSTS, ...localhostAllowedHostnames()]);
  const allowedOrigins = unique([publicHost, ...env.ALLOWED_ORIGINS, ...localhostAllowedOrigins()]);

  const app = createMcpExpressApp({
    host: env.HTTP_HOST,
    allowedHosts,
    allowedOrigins,
    jsonLimit: env.HTTP_JSON_LIMIT,
  });
  app.disable("x-powered-by");

  // Access log: method, path, status, duration. Headers and bodies are never logged.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const started = process.hrtime.bigint();
    res.on("finish", () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      logger.info("http_request", {
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Math.round(durationMs * 10) / 10,
      });
    });
    next();
  });

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ status: "ok", server: SERVER_INFO.name, version: SERVER_INFO.version });
  });

  const mcpHandler = createMcpHandler(() => createMcpServer({ transport: "http", logger }), {
    onerror: (error) => logger.error("mcp_handler_error", { error }),
  });
  const nodeHandler = toNodeHandler(mcpHandler, {
    onerror: (error) => logger.error("mcp_adapter_error", { error }),
  });
  app.all(MCP_PATH, (req: Request, res: Response) => void nodeHandler(req, res, req.body));

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: "not_found" });
  });

  // Last-resort error handler: log internally, never leak details.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = typeof err === "object" && err !== null && "status" in err && typeof err.status === "number" ? err.status : 500;
    if (status >= 500) logger.error("http_unhandled_error", { error: err });
    if (!res.headersSent) res.status(status).json({ error: status >= 500 ? "internal_error" : "bad_request" });
  });

  return { app, mcpHandler };
}

export interface RunningHttpServer {
  server: Server;
  url: string;
  close: () => Promise<void>;
}

export async function startHttpServer(env: Env, logger: Logger): Promise<RunningHttpServer> {
  const { app, mcpHandler } = createHttpApp(env, logger);

  const server = await new Promise<Server>((resolve, reject) => {
    const s = app.listen(env.HTTP_PORT, env.HTTP_HOST, (error?: Error) => (error ? reject(error) : resolve(s)));
  });
  const { port } = server.address() as AddressInfo;
  const url = `http://${env.HTTP_HOST}:${port}${MCP_PATH}`;

  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      await mcpHandler.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
      });
    })());

  return { server, url, close };
}
