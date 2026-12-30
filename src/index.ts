import { consoleLoginFor, loadEnv, SERVER_INFO } from "./config/env.js";
import { createLogger } from "./utils/logger.js";
import { MockAuthkeyApi } from "./services/authkey.mock.js";
import { LiveAuthkeyApi } from "./services/authkey.live.js";
import type { AuthkeyApi } from "./services/authkey.service.js";
import { startHttpServer, type HttpDeps } from "./mcp/transports/http.js";
import { createOAuthComponents } from "./auth/setup.js";
import type { AuthkeyApiFactory } from "./services/customer.service.js";
import { startStdioServer } from "./mcp/transports/stdio.js";

type Transport = "stdio" | "http";

function resolveTransport(argv: string[]): Transport {
  const flag = argv.find((arg) => arg.startsWith("--transport="))?.split("=")[1] ?? process.env.MCP_TRANSPORT ?? "stdio";
  if (flag !== "stdio" && flag !== "http") {
    throw new Error(`Unknown transport "${flag}". Use --transport=stdio or --transport=http.`);
  }
  return flag;
}

async function main(): Promise<void> {
  const env = loadEnv();
  const transport = resolveTransport(process.argv.slice(2));
  const logger = createLogger(env.LOG_LEVEL, { service: SERVER_INFO.name, transport });

  const apiFactory: AuthkeyApiFactory =
    env.AUTHKEY_MODE === "live"
      ? (apiKey) => {
          const consoleLogin = consoleLoginFor(env, apiKey);
          return new LiveAuthkeyApi({
            apiKey,
            logger,
            timeoutMs: env.AUTHKEY_TIMEOUT_MS,
            apiBaseUrl: env.AUTHKEY_API_BASE_URL,
            consoleBaseUrl: env.AUTHKEY_CONSOLE_BASE_URL,
            webBaseUrl: env.AUTHKEY_WEB_BASE_URL,
            napiBaseUrl: env.AUTHKEY_NAPI_BASE_URL,
            ...(consoleLogin ? { console: consoleLogin } : {}),
          });
        }
      : () => new MockAuthkeyApi();
  if (env.AUTHKEY_MODE === "live") {
    logger.warn("authkey_live_mode", { detail: "Tools call the real Authkey API. Messages are sent and charged." });
  } else {
    logger.warn("authkey_mock_mode", { detail: "Authkey API calls return mock data; nothing is sent." });
  }

  /** Single-account mode (STDIO, or HTTP with AUTH_MODE=none): the key from AUTHKEY_API_KEY. */
  const singleAccount = (): AuthkeyApi => {
    if (env.AUTHKEY_MODE === "live" && !env.AUTHKEY_API_KEY) {
      throw new Error("AUTHKEY_API_KEY is required for this transport when AUTHKEY_MODE=live");
    }
    return apiFactory(env.AUTHKEY_API_KEY ?? "");
  };

  let shutdown: () => Promise<void>;

  if (transport === "stdio") {
    const handle = startStdioServer({ logger, authkey: singleAccount() });
    shutdown = () => handle.close();
    logger.info("server_started", { version: SERVER_INFO.version });
  } else {
    let httpDeps: HttpDeps;
    let closeStore = async () => {};
    if (env.AUTH_MODE === "oauth") {
      const oauth = await createOAuthComponents(env, logger, apiFactory);
      httpDeps = { logger, oauth };
      closeStore = () => oauth.store.close();
    } else {
      // Without login, anyone who can reach the port acts with AUTHKEY_API_KEY: loopback only.
      if (!["127.0.0.1", "localhost", "::1"].includes(env.HTTP_HOST)) {
        throw new Error(`AUTH_MODE=none serves one Authkey account without login, so HTTP_HOST must be a loopback address (got ${env.HTTP_HOST}). Use AUTH_MODE=oauth to listen publicly.`);
      }
      logger.warn("auth_disabled", { detail: "AUTH_MODE=none: one Authkey account, no login. Local development only." });
      httpDeps = { logger, authkey: singleAccount() };
    }
    if (env.NODE_ENV === "production" && env.TRUST_PROXY === 0) {
      logger.warn("trust_proxy_unset", {
        detail: "TRUST_PROXY=0: behind a load balancer every visitor shares its IP, so per-IP sign-in limits would apply to everyone together. Set TRUST_PROXY to the number of proxies.",
      });
    }
    const http = await startHttpServer(env, httpDeps);
    shutdown = async () => {
      await http.close();
      await closeStore();
    };
    logger.info("server_started", {
      version: SERVER_INFO.version,
      url: http.url,
      publicUrl: env.PUBLIC_BASE_URL,
      auth: env.AUTH_MODE,
    });
  }

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info("server_stopping", { signal });
    const force = setTimeout(() => {
      logger.error("shutdown_timeout");
      process.exit(1);
    }, 10_000);
    force.unref();
    shutdown()
      .then(() => process.exit(signal === "uncaughtException" ? 1 : 0))
      .catch((error: unknown) => {
        logger.error("shutdown_failed", { error });
        process.exit(1);
      });
  };

  process.on("unhandledRejection", (reason) => logger.error("unhandled_rejection", { error: reason }));
  process.on("uncaughtException", (error) => {
    logger.error("uncaught_exception", { error });
    stop("uncaughtException");
  });
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}

main().catch((error: unknown) => {
  // Logger may not exist yet (e.g. invalid env), so write a minimal JSON line directly.
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(JSON.stringify({ level: "error", msg: "startup_failed", error: message }) + "\n");
  process.exit(1);
});
