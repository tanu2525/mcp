import { loadEnv, SERVER_INFO } from "./config/env.js";
import { createLogger } from "./utils/logger.js";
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

  let shutdown: () => Promise<void>;

  if (transport === "stdio") {
    const handle = startStdioServer(logger);
    shutdown = () => handle.close();
    logger.info("server_started", { version: SERVER_INFO.version });
  } else {
    const http = await startHttpServer(env, logger);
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
