import { createLogger, type Logger } from "../src/utils/logger.js";
import { loadEnv, type Env } from "../src/config/env.js";

/** Logger that captures lines instead of writing to stderr. */
export function captureLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  return { logger: createLogger("debug", {}, (line) => lines.push(line)), lines };
}

export function testEnv(overrides: Record<string, string> = {}): Env {
  return loadEnv({ NODE_ENV: "test", HTTP_HOST: "127.0.0.1", HTTP_PORT: "0", ...overrides });
}
