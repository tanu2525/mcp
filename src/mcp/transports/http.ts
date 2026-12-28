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
import type { ClientRegistry } from "../../auth/clients.js";
import { mcpAuth } from "../../auth/middleware.js";
import { createOAuthRouter, resourceMetadataUrl } from "../../auth/oauth.server.js";
import type { AuthStore } from "../../auth/store.js";
import type { AuthkeyAuthExtra, TokenService } from "../../auth/token.service.js";
import type { AuthkeyApi } from "../../services/authkey.service.js";
import type { CustomerService } from "../../services/customer.service.js";
import type { Logger } from "../../utils/logger.js";
import { createMcpServer } from "../server.js";

/** OAuth mode: everything needed to sign customers in and resolve their Authkey account. */
export interface OAuthComponents {
  store: AuthStore;
  clients: ClientRegistry;
  tokens: TokenService;
  customers: CustomerService;
}

/**
 * Exactly one of:
 * - authkey: single-account mode (AUTH_MODE=none, local development);
 * - oauth: every request is authenticated and served with the caller's own Authkey account.
 */
export interface HttpDeps {
  logger: Logger;
  authkey?: AuthkeyApi;
  oauth?: OAuthComponents;
}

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
export function createHttpApp(env: Env, deps: HttpDeps): HttpApp {
  const { logger, oauth } = deps;
  if (Boolean(oauth) === Boolean(deps.authkey)) throw new Error("createHttpApp needs exactly one of authkey or oauth");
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
  if (env.TRUST_PROXY > 0) app.set("trust proxy", env.TRUST_PROXY);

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

  const issuer = new URL(env.PUBLIC_BASE_URL).origin;
  const resource = `${issuer}${MCP_PATH}`;
  const metadataUrl = resourceMetadataUrl(issuer, MCP_PATH);

  // One McpServer per request, bound to the caller's own Authkey account in OAuth mode.
  const mcpHandler = createMcpHandler(
    async (ctx) => {
      if (!oauth) return createMcpServer({ logger, authkey: deps.authkey!, transport: "http" });
      const customerId = (ctx.authInfo?.extra as AuthkeyAuthExtra | undefined)?.customerId;
      if (!customerId) throw new Error("MCP request reached the handler without an authenticated customer");
      return createMcpServer({
        logger: logger.child({ customerId }),
        authkey: await oauth.customers.apiFor(customerId),
        transport: "http",
        scopes: ctx.authInfo?.scopes ?? [],
        account: { customerId, disconnect: () => oauth.customers.disconnect(customerId) },
      });
    },
    { onerror: (error) => logger.error("mcp_handler_error", { error }) },
  );
  const nodeHandler = toNodeHandler(mcpHandler, {
    onerror: (error) => logger.error("mcp_adapter_error", { error }),
  });

  // CORS for browser-based MCP clients (e.g. MCP Inspector). Only origins that passed the
  // Origin check above get here, so the request origin is echoed back. No cookies are used.
  app.use(MCP_PATH, (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin) {
      res.set({
        "Access-Control-Allow-Origin": origin,
        Vary: "Origin",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
        "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version",
        "Access-Control-Max-Age": "600",
      });
    }
    if (req.method === "OPTIONS") return void res.status(204).end();
    next();
  });

  if (oauth) {
    app.use(createOAuthRouter({ issuer, resource, mcpPath: MCP_PATH, logger, ...oauth }));
    app.all(MCP_PATH, ...mcpAuth({ tokens: oauth.tokens, resource, resourceMetadataUrl: metadataUrl }), (req: Request, res: Response) =>
      void nodeHandler(req, res, req.body),
    );
  } else {
    app.all(MCP_PATH, (req: Request, res: Response) => void nodeHandler(req, res, req.body));
  }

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

export async function startHttpServer(env: Env, deps: HttpDeps): Promise<RunningHttpServer> {
  const { app, mcpHandler } = createHttpApp(env, deps);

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
