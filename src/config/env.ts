import * as z from "zod/v4";

/**
 * Environment configuration, validated once at startup.
 * Anything missing or malformed fails fast with a readable message.
 */

const csv = z
  .string()
  .optional()
  .transform((value) =>
    (value ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

  /** Interface the HTTP server binds to. Keep 127.0.0.1 locally; 0.0.0.0 inside containers. */
  HTTP_HOST: z.string().min(1).default("127.0.0.1"),
  HTTP_PORT: z.coerce.number().int().min(0).max(65535).default(3000),

  /** Public origin clients reach the server on, e.g. https://mcp.authkey.io */
  PUBLIC_BASE_URL: z.url().default("http://127.0.0.1:3000"),

  /** Extra Host header names accepted (DNS-rebinding protection). The PUBLIC_BASE_URL host is always allowed. */
  ALLOWED_HOSTS: csv,
  /** Origins (hostnames) accepted for browser-based clients. Requests without an Origin header always pass. */
  ALLOWED_ORIGINS: csv,

  /** Upper bound on JSON request bodies. */
  HTTP_JSON_LIMIT: z.string().default("1mb"),

  /**
   * mock: no Authkey calls, nothing is sent (default).
   * live: real Authkey API using AUTHKEY_API_KEY. Single-account mode until OAuth (Phase 7).
   */
  AUTHKEY_MODE: z.enum(["mock", "live"]).default("mock"),
  /** Authkey account API key. Required when AUTHKEY_MODE=live. Never logged. */
  AUTHKEY_API_KEY: z.string().trim().optional(),
  AUTHKEY_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(10000),
  AUTHKEY_API_BASE_URL: z.url().default("https://api.authkey.io"),
  AUTHKEY_CONSOLE_BASE_URL: z.url().default("https://console.authkey.io"),
  AUTHKEY_WEB_BASE_URL: z.url().default("https://authkey.io"),
}).superRefine((env, ctx) => {
  if (env.AUTHKEY_MODE === "live" && !env.AUTHKEY_API_KEY) {
    ctx.addIssue({ code: "custom", path: ["AUTHKEY_API_KEY"], message: "is required when AUTHKEY_MODE=live" });
  }
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = EnvSchema.safeParse(source);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  return result.data;
}

export const SERVER_INFO = {
  name: "authkey-mcp",
  version: "1.0.0",
} as const;

/** Path the Streamable HTTP MCP endpoint is mounted at. */
export const MCP_PATH = "/mcp";
