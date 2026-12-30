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

  /** Number of reverse proxies in front of the server (for the client IP used by rate limits). 0 = none. */
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),

  /** Upper bound on JSON request bodies. */
  HTTP_JSON_LIMIT: z.string().default("1mb"),

  /**
   * mock: no Authkey calls, nothing is sent (default).
   * live: real Authkey API: with AUTHKEY_API_KEY (STDIO, AUTH_MODE=none) or each customer's own key (AUTH_MODE=oauth).
   */
  AUTHKEY_MODE: z.enum(["mock", "live"]).default("mock"),
  /** Authkey account API key. Required when AUTHKEY_MODE=live. Never logged. */
  AUTHKEY_API_KEY: z.string().trim().optional(),
  AUTHKEY_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(10000),
  AUTHKEY_API_BASE_URL: z.url().default("https://api.authkey.io"),
  AUTHKEY_CONSOLE_BASE_URL: z.url().default("https://console.authkey.io"),
  AUTHKEY_WEB_BASE_URL: z.url().default("https://authkey.io"),
  AUTHKEY_NAPI_BASE_URL: z.url().default("https://napi.authkey.io"),
  /**
   * Console login of the AUTHKEY_API_KEY account, for get_message_report (its endpoints
   * do not take the API key). Only ever used with that key, never for another customer.
   */
  AUTHKEY_CONSOLE_USER_ID: z.string().trim().regex(/^\d*$/, "must be digits only").optional(),
  AUTHKEY_CONSOLE_TOKEN: z.string().trim().optional(),

  /**
   * HTTP authentication.
   * none: one Authkey account from AUTHKEY_API_KEY, no login (local development only; refused in production).
   * oauth: every customer connects their own Authkey account through OAuth 2.1 (production).
   * STDIO always uses AUTHKEY_API_KEY.
   */
  AUTH_MODE: z.enum(["none", "oauth"]).default("none"),
  /** Where OAuth clients, tokens and encrypted customer credentials are kept. memory is lost on restart. */
  AUTH_STORE: z.enum(["memory", "mongo"]).default("memory"),
  MONGODB_URI: z.string().trim().optional(),
  MONGODB_DB: z.string().trim().min(1).default("authkey_mcp"),
  /**
   * 32-byte key (base64) that encrypts customer Authkey keys at rest (AES-256-GCM).
   * Kept outside the database. Generate: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   */
  CREDENTIALS_ENCRYPTION_KEY: z.string().trim().optional(),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(3600),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().min(3600).max(90 * 86400).default(30 * 86400),

  /** MCP requests per minute for one customer (per client IP when AUTH_MODE=none). */
  MCP_REQUESTS_PER_MINUTE: z.coerce.number().int().min(1).max(10000).default(120),
  /** Charged sends (SMS, WhatsApp, Email, Voice, RCS, OTP) per minute for one account. */
  SEND_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(10000).default(30),
  /** Charged sends per UTC day for one account. */
  SEND_LIMIT_PER_DAY: z.coerce.number().int().min(1).max(1_000_000).default(1000),
}).superRefine((env, ctx) => {
  if (env.AUTHKEY_MODE === "live" && env.AUTH_MODE === "none" && !env.AUTHKEY_API_KEY) {
    ctx.addIssue({ code: "custom", path: ["AUTHKEY_API_KEY"], message: "is required when AUTHKEY_MODE=live and AUTH_MODE=none" });
  }
  if (Boolean(env.AUTHKEY_CONSOLE_USER_ID) !== Boolean(env.AUTHKEY_CONSOLE_TOKEN)) {
    ctx.addIssue({ code: "custom", path: ["AUTHKEY_CONSOLE_TOKEN"], message: "must be set together with AUTHKEY_CONSOLE_USER_ID" });
  } else if (env.AUTHKEY_CONSOLE_TOKEN && !env.AUTHKEY_API_KEY) {
    ctx.addIssue({ code: "custom", path: ["AUTHKEY_API_KEY"], message: "is required with AUTHKEY_CONSOLE_TOKEN: it says which account the token belongs to" });
  }
  if (env.NODE_ENV === "production" && env.AUTH_MODE !== "oauth") {
    ctx.addIssue({ code: "custom", path: ["AUTH_MODE"], message: "must be oauth in production" });
  }
  if (env.NODE_ENV === "production" && env.AUTHKEY_MODE !== "live") {
    // In mock mode any key paired with the demo email signs in.
    ctx.addIssue({ code: "custom", path: ["AUTHKEY_MODE"], message: "must be live in production" });
  }
  if (env.AUTH_MODE === "oauth") {
    const key = env.CREDENTIALS_ENCRYPTION_KEY ? Buffer.from(env.CREDENTIALS_ENCRYPTION_KEY, "base64") : undefined;
    if (!key || key.length !== 32) {
      ctx.addIssue({
        code: "custom",
        path: ["CREDENTIALS_ENCRYPTION_KEY"],
        message: "must be 32 random bytes, base64-encoded, when AUTH_MODE=oauth",
      });
    }
    if (env.NODE_ENV === "production" && env.AUTH_STORE !== "mongo") {
      ctx.addIssue({ code: "custom", path: ["AUTH_STORE"], message: "must be mongo in production" });
    }
    if (env.NODE_ENV === "production" && !env.PUBLIC_BASE_URL.startsWith("https://")) {
      ctx.addIssue({ code: "custom", path: ["PUBLIC_BASE_URL"], message: "must be https:// in production (OAuth requires HTTPS)" });
    }
  }
  if (env.AUTH_STORE === "mongo" && !env.MONGODB_URI) {
    ctx.addIssue({ code: "custom", path: ["MONGODB_URI"], message: "is required when AUTH_STORE=mongo" });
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

/** The console login, but only for the API key it belongs to: other customers must never act with it. */
export function consoleLoginFor(env: Env, apiKey: string): { userId: string; token: string } | undefined {
  const { AUTHKEY_API_KEY: owner, AUTHKEY_CONSOLE_USER_ID: userId, AUTHKEY_CONSOLE_TOKEN: token } = env;
  return owner && apiKey === owner && userId && token ? { userId, token } : undefined;
}

export const SERVER_INFO = {
  name: "authkey-mcp",
  version: "1.0.0",
} as const;

/** Path the Streamable HTTP MCP endpoint is mounted at. */
export const MCP_PATH = "/mcp";
