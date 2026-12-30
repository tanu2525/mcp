import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { hostHeaderValidation, originValidation } from "@modelcontextprotocol/express";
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
import { RateLimiter } from "../../auth/rate-limit.js";
import { MemorySharedState, type SharedState } from "../../auth/shared-state.js";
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
  /** Rate limits and duplicate-send guard. Unset: in memory (development and tests). */
  state?: SharedState;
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

/** Hostname-safe JSON-RPC error for requests refused before they reach MCP. */
function rpcError(res: Response, status: number, message: string) {
  res.status(status).json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });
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

  const state = oauth?.state ?? new MemorySharedState();
  const sendLimits = { perMinute: env.SEND_LIMIT_PER_MINUTE, perDay: env.SEND_LIMIT_PER_DAY };
  const https = new URL(env.PUBLIC_BASE_URL).protocol === "https:";

  const app = express();
  app.disable("x-powered-by");
  if (env.TRUST_PROXY > 0) app.set("trust proxy", env.TRUST_PROXY);

  // Security headers on every response. Pages and metadata override Cache-Control / Referrer-Policy.
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
      ...(https ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" } : {}),
    });
    next();
  });

  // Access log, first so that every response is logged, including requests refused by the
  // Host / Origin checks below. Method, path, status and duration only: headers, bodies and
  // query strings (which can hold OAuth codes) are never logged. Refusals are logged as warnings
  // with the client IP, for abuse investigation.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const started = process.hrtime.bigint();
    res.on("finish", () => {
      const durationMs = Math.round((Number(process.hrtime.bigint() - started) / 1e6) * 10) / 10;
      const status = res.statusCode;
      const customerId = (req.auth?.extra as AuthkeyAuthExtra | undefined)?.customerId;
      const fields = { method: req.method, path: req.path, status, durationMs, ...(customerId ? { customerId } : {}) };
      if (status === 403 || status === 429 || status === 421) logger.warn("http_request_refused", { ...fields, ip: req.ip });
      else logger.info("http_request", fields);
    });
    next();
  });

  // DNS-rebinding protection: only these Host / Origin hostnames are accepted.
  // Localhost names are always allowed so container health checks and local tools work.
  app.use(hostHeaderValidation(unique([publicHost, ...env.ALLOWED_HOSTS, ...localhostAllowedHostnames()])));
  app.use(originValidation(unique([publicHost, ...env.ALLOWED_ORIGINS, ...localhostAllowedOrigins()])));
  app.use(express.json({ inflate: false, limit: env.HTTP_JSON_LIMIT }));

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ status: "ok", server: SERVER_INFO.name, version: SERVER_INFO.version });
  });

  const issuer = new URL(env.PUBLIC_BASE_URL).origin;
  const resource = `${issuer}${MCP_PATH}`;
  const metadataUrl = resourceMetadataUrl(issuer, MCP_PATH);

  // One McpServer per request, bound to the caller's own Authkey account in OAuth mode.
  const mcpHandler = createMcpHandler(
    async (ctx) => {
      if (!oauth) return createMcpServer({ logger, authkey: deps.authkey!, transport: "http", sendLimits });
      const { customerId, familyId } = (ctx.authInfo?.extra ?? {}) as Partial<AuthkeyAuthExtra>;
      if (!customerId || !familyId) throw new Error("MCP request reached the handler without an authenticated customer");
      return createMcpServer({
        logger: logger.child({ customerId }),
        authkey: await oauth.customers.apiFor(customerId),
        transport: "http",
        scopes: ctx.authInfo?.scopes ?? [],
        account: {
          customerId,
          disconnect: () => oauth.store.revokeFamily(familyId),
          disconnectAllUrl: `${issuer}/disconnect`,
        },
        state,
        sendLimits,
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

  // Per-customer request limit (per client IP without OAuth), shared across instances.
  const requestLimiter = new RateLimiter(state, "mcp", env.MCP_REQUESTS_PER_MINUTE, 60_000).middleware(
    (_req, res, wait) => rpcError(res, 429, `Too many requests. Try again in ${wait} seconds.`),
    (req) => (req.auth?.extra as AuthkeyAuthExtra | undefined)?.customerId ?? `ip:${req.ip ?? "unknown"}`,
  );
  const serveMcp = (req: Request, res: Response) => void nodeHandler(req, res, req.body);

  if (oauth) {
    app.use(createOAuthRouter({ issuer, resource, mcpPath: MCP_PATH, logger, ...oauth, state }));
    app.all(MCP_PATH, ...mcpAuth({ tokens: oauth.tokens, resource, resourceMetadataUrl: metadataUrl }), requestLimiter, serveMcp);
  } else {
    app.all(MCP_PATH, requestLimiter, serveMcp);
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
  // Slow-client protection: the whole request must arrive within 30s (responses are not limited).
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;
  // Longer than typical load-balancer idle timeouts (60s), so the proxy closes idle connections first.
  server.keepAliveTimeout = 65_000;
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
