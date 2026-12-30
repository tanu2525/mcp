import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { isAllowedRedirectUri, isMetadataDocumentUrl, isPrivateAddress } from "../src/auth/clients.js";
import { CredentialCipher, pkceChallenge } from "../src/auth/crypto.js";
import { escapeHtml } from "../src/auth/pages.js";
import { RateLimiter } from "../src/auth/rate-limit.js";
import { MemorySharedState } from "../src/auth/shared-state.js";
import { ALL_SCOPES, TOOL_SCOPES, parseScopes, requiredScope } from "../src/auth/scopes.js";
import { sameResource } from "../src/auth/token.service.js";
import { loadEnv } from "../src/config/env.js";
import { createMcpServer } from "../src/mcp/server.js";
import { MockAuthkeyApi } from "../src/services/authkey.mock.js";
import { captureLogger } from "./helpers.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function connect(scopes?: string[]) {
  const { logger } = captureLogger();
  const authkey = new MockAuthkeyApi();
  const server = createMcpServer({
    transport: "http",
    logger,
    authkey,
    ...(scopes ? { scopes, account: { customerId: "c1", disconnect: async () => {} } } : {}),
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "auth-units", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  return { client, authkey };
}

describe("scopes", () => {
  it("maps every registered tool to a scope", async () => {
    const { client } = await connect(ALL_SCOPES);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(Object.keys(TOOL_SCOPES).sort());
  });

  it("tool handlers refuse to run without their scope, even if the HTTP check were bypassed", async () => {
    const { client, authkey } = await connect(["authkey:read"]);
    const r = await client.callTool({
      name: "send_sms",
      arguments: { mobile: "9876543210", country_code: "91", template_id: "1002", variables: { var1: "A" } },
    });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain("authkey:send");
    expect((await client.callTool({ name: "check_balance", arguments: {} })).isError).toBeFalsy();
    expect(authkey.calls.map((c) => c.method)).toEqual(["getAccount"]);
  });

  it("offers disconnect_authkey only in OAuth mode, and every tool without scopes", async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("disconnect_authkey");
    expect(names).toContain("send_sms");
  });

  it("parses scopes and treats unknown tools as needing everything", () => {
    expect(parseScopes("authkey:send openid authkey:read")).toEqual(["authkey:read", "authkey:send"]);
    expect(parseScopes("")).toEqual([]);
    expect(requiredScope("get_server_status")).toEqual([]);
    expect(requiredScope("send_sms")).toEqual(["authkey:send"]);
    expect(requiredScope("brand_new_tool")).toEqual(ALL_SCOPES);
  });
});

describe("crypto", () => {
  it("encrypts with a random IV and authenticates the context", () => {
    const cipher = new CredentialCipher(randomBytes(32).toString("base64"));
    const a = cipher.encrypt("secret-key", "ctx");
    const b = cipher.encrypt("secret-key", "ctx");
    expect(a).not.toBe(b);
    expect(cipher.decrypt(a, "ctx")).toBe("secret-key");
    expect(() => cipher.decrypt(a, "other")).toThrow();
    const parts = a.split(".");
    parts[3] = Buffer.from("tampered").toString("base64url");
    expect(() => cipher.decrypt(parts.join("."), "ctx")).toThrow();
    expect(() => new CredentialCipher(randomBytes(16).toString("base64"))).toThrow(/32 bytes/);
  });

  it("computes the RFC 7636 S256 challenge", () => {
    // RFC 7636 appendix B
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
});

describe("redirect URIs, client IDs and SSRF guard", () => {
  it("allows https and loopback http only", () => {
    for (const ok of ["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:5000/cb", "http://localhost/cb", "http://[::1]:8080/cb"]) {
      expect(isAllowedRedirectUri(ok), ok).toBe(true);
    }
    for (const bad of ["http://example.com/cb", "https://a.example/cb#x", "javascript:alert(1)", "https://u:p@a.example/cb", "not a url"]) {
      expect(isAllowedRedirectUri(bad), bad).toBe(false);
    }
  });

  it("recognises metadata document client IDs", () => {
    expect(isMetadataDocumentUrl("https://chatgpt.com/oauth/client.json")).toBe(true);
    for (const bad of ["https://chatgpt.com/", "http://a.example/c.json", "https://a.example/c.json?x=1", "akm_client_1"]) {
      expect(isMetadataDocumentUrl(bad), bad).toBe(false);
    }
  });

  it("flags private, loopback, link-local and mapped addresses", () => {
    for (const ip of ["10.1.2.3", "127.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["93.184.216.34", "8.8.8.8", "2606:4700::1111"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });
});

describe("misc", () => {
  it("compares resources ignoring a trailing slash and fragment", () => {
    expect(sameResource("https://mcp.authkey.io/mcp/", "https://mcp.authkey.io/mcp")).toBe(true);
    expect(sameResource("https://mcp.authkey.io/mcp#x", "https://mcp.authkey.io/mcp")).toBe(true);
    expect(sameResource("https://evil.example/mcp", "https://mcp.authkey.io/mcp")).toBe(false);
  });

  it("escapes HTML", () => {
    expect(escapeHtml(`<script>"x" & 'y'</script>`)).toBe("&lt;script&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/script&gt;");
  });

  it("rate limits per key within a window", async () => {
    const state = new MemorySharedState();
    const limiter = new RateLimiter(state, "t", 2, 1000);
    expect([await limiter.hit("a", 0), await limiter.hit("a", 10), await limiter.hit("a", 20)]).toEqual([0, 0, 1]);
    expect(await limiter.hit("b", 20)).toBe(0);
    expect(await limiter.hit("a", 1001)).toBe(0);
    // Limiters with different names do not share counts.
    expect(await new RateLimiter(state, "other", 2, 1000).hit("a", 20)).toBe(0);
  });
});

describe("environment rules", () => {
  const key = randomBytes(32).toString("base64");
  const issues = (env: Record<string, string>) => {
    try {
      loadEnv(env);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };

  it("refuses unsafe production settings", () => {
    expect(issues({ NODE_ENV: "production" })).toMatch(/AUTH_MODE: must be oauth in production/);
    const prod = { NODE_ENV: "production", AUTH_MODE: "oauth", CREDENTIALS_ENCRYPTION_KEY: key };
    expect(issues(prod)).toMatch(/AUTH_STORE: must be mongo in production/);
    expect(issues({ ...prod, AUTH_STORE: "mongo" })).toMatch(/MONGODB_URI: is required/);
    expect(issues({ ...prod, AUTH_STORE: "mongo", MONGODB_URI: "mongodb://db/x", PUBLIC_BASE_URL: "http://mcp.authkey.io" })).toMatch(
      /PUBLIC_BASE_URL: must be https/,
    );
    const good = { ...prod, AUTH_STORE: "mongo", MONGODB_URI: "mongodb://db/x", PUBLIC_BASE_URL: "https://mcp.authkey.io" };
    expect(issues(good)).toMatch(/AUTHKEY_MODE: must be live in production/);
    expect(issues({ ...good, AUTHKEY_MODE: "live" })).toBe("");
  });

  it("needs a 32-byte encryption key for OAuth", () => {
    expect(issues({ AUTH_MODE: "oauth" })).toMatch(/CREDENTIALS_ENCRYPTION_KEY/);
    expect(issues({ AUTH_MODE: "oauth", CREDENTIALS_ENCRYPTION_KEY: randomBytes(16).toString("base64") })).toMatch(/32 random bytes/);
    expect(issues({ AUTH_MODE: "oauth", CREDENTIALS_ENCRYPTION_KEY: key })).toBe("");
    expect(issues({ AUTH_MODE: "oauth", AUTHKEY_MODE: "live", CREDENTIALS_ENCRYPTION_KEY: key })).toBe("");
  });
});
