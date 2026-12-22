import { describe, expect, it } from "vitest";
import { createLogger, redact } from "../src/utils/logger.js";
import { AppError, toPublicError } from "../src/utils/errors.js";
import { loadEnv } from "../src/config/env.js";

describe("logger", () => {
  it("redacts sensitive keys at any depth", () => {
    const out = redact({
      authkey: "abc",
      nested: { Authorization: "Bearer x", access_token: "t", apiKey: "k", keep: "visible" },
      list: [{ password: "p" }],
    });
    expect(out).toEqual({
      authkey: "[REDACTED]",
      nested: { Authorization: "[REDACTED]", access_token: "[REDACTED]", apiKey: "[REDACTED]", keep: "visible" },
      list: [{ password: "[REDACTED]" }],
    });
  });

  it("writes JSON lines and honours the level threshold", () => {
    const lines: string[] = [];
    const log = createLogger("info", { service: "t" }, (l) => lines.push(l));
    log.debug("hidden");
    log.info("shown", { token: "secret-value" });
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!);
    expect(entry).toMatchObject({ level: "info", msg: "shown", service: "t", token: "[REDACTED]" });
    expect(lines[0]).not.toContain("secret-value");
  });
});

describe("errors", () => {
  it("exposes only the public message of an AppError", () => {
    const err = new AppError("UPSTREAM_ERROR", "Authkey is unavailable.", { internalMessage: "500 from upstream: key=abc" });
    expect(toPublicError(err)).toEqual({ code: "UPSTREAM_ERROR", message: "Authkey is unavailable." });
  });

  it("hides unknown errors behind a generic message", () => {
    expect(toPublicError(new Error("db password is hunter2"))).toEqual({
      code: "INTERNAL_ERROR",
      message: "An unexpected error occurred. Please try again later.",
    });
  });
});

describe("env", () => {
  it("applies defaults", () => {
    const env = loadEnv({});
    expect(env).toMatchObject({ HTTP_HOST: "127.0.0.1", HTTP_PORT: 3000, LOG_LEVEL: "info", ALLOWED_HOSTS: [] });
  });

  it("parses comma-separated lists", () => {
    expect(loadEnv({ ALLOWED_HOSTS: " a.com, b.com ,," }).ALLOWED_HOSTS).toEqual(["a.com", "b.com"]);
  });

  it("fails fast on invalid values", () => {
    expect(() => loadEnv({ HTTP_PORT: "99999" })).toThrow(/HTTP_PORT/);
    expect(() => loadEnv({ PUBLIC_BASE_URL: "not a url" })).toThrow(/PUBLIC_BASE_URL/);
  });
});
