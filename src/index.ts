import { loadEnv, SERVER_INFO } from "./config/env.js";
import { createLogger } from "./utils/logger.js";
import { MockAuthkeyApi } from "./services/authkey.mock.js";
import { LiveAuthkeyApi } from "./services/authkey.live.js";
import type { AuthkeyApi } from "./services/authkey.service.js";
import { startHttpServer } from "./mcp/transports/http.js";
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

  // Single-account mode: one Authkey key from the environment.
  // Phase 7 resolves the client per customer from the authenticated request instead.
  let authkey: AuthkeyApi;
  if (env.AUTHKEY_MODE === "live" && env.AUTHKEY_API_KEY) {
    authkey = new LiveAuthkeyApi({
      apiKey: env.AUTHKEY_API_KEY,
      logger,
      timeoutMs: env.AUTHKEY_TIMEOUT_MS,
      apiBaseUrl: env.AUTHKEY_API_BASE_URL,
      consoleBaseUrl: env.AUTHKEY_CONSOLE_BASE_URL,
      webBaseUrl: env.AUTHKEY_WEB_BASE_URL,
    });
    logger.warn("authkey_live_mode", { detail: "Tools call the real Authkey API. Messages are sent and charged." });
  } else {
    authkey = new MockAuthkeyApi();
    logger.warn("authkey_mock_mode", { detail: "Authkey API calls return mock data; nothing is sent." });
  }
  const deps = { logger, authkey };

  let shutdown: () => Promise<void>;

  if (transport === "stdio") {
    const handle = startStdioServer(deps);
    shutdown = () => handle.close();
    logger.info("server_started", { version: SERVER_INFO.version });
  } else {
    const http = await startHttpServer(env, deps);
    shutdown = http.close;
    logger.info("server_started", { version: SERVER_INFO.version, url: http.url, publicUrl: env.PUBLIC_BASE_URL });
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
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        logger.error("shutdown_failed", { error });
        process.exit(1);
      });
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}

main().catch((error: unknown) => {
  // Logger may not exist yet (e.g. invalid env), so write a minimal JSON line directly.
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(JSON.stringify({ level: "error", msg: "startup_failed", error: message }) + "\n");
  process.exit(1);
});
