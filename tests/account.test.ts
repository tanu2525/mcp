import { afterEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "../src/mcp/server.js";
import { MockAuthkeyApi, MOCK_ACCOUNT_RESPONSE, type MockAuthkeyOptions } from "../src/services/authkey.mock.js";
import { parseAccountResponse } from "../src/services/authkey.service.js";
import { AppError } from "../src/utils/errors.js";
import { captureLogger } from "./helpers.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function connect(options: MockAuthkeyOptions = {}) {
  const { logger, lines } = captureLogger();
  const authkey = new MockAuthkeyApi(options);
  const server = createMcpServer({ transport: "stdio", logger, authkey });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "account-test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  return { client, authkey, lines };
}

const textOf = (result: { content?: unknown }) =>
  ((result.content as Array<{ text?: string }> | undefined) ?? []).map((c) => c.text ?? "").join("\n");

const call = (client: Client, name: string) => client.callTool({ name, arguments: {} });

describe("account tools: discovery", () => {
  it("registers all three account tools as read-only", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    for (const name of ["check_balance", "get_account_info", "validate_authkey_credentials"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(tool?.outputSchema?.type).toBe("object");
    }
  });
});

describe("check_balance", () => {
  it("returns balance and currency only", async () => {
    const { client, authkey } = await connect();
    const result = await call(client, "check_balance");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ balance: 180.426684, currency: "INR" });
    expect(textOf(result)).toBe("Authkey balance: 180.426684 INR.");
    expect(authkey.calls).toEqual([{ method: "getAccount" }]);
    expect(JSON.stringify(result)).not.toContain(MOCK_ACCOUNT_RESPONSE.email);
  });

  it("masks unexpected errors (e.g. network failures) without leaking details", async () => {
    const { client } = await connect({ failWith: new Error("ECONNRESET authkey=SECRET123") });
    const result = await call(client, "check_balance");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("INTERNAL_ERROR");
    expect(JSON.stringify(result)).not.toContain("SECRET123");
  });

  it("reports a rejected key as UNAUTHORIZED", async () => {
    const { client, lines } = await connect({ accountResponse: { success: false } });
    const result = await call(client, "check_balance");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Authkey did not accept the account credentials. (code: UNAUTHORIZED)");
    expect(lines.some((l) => l.includes('"tool_failed"'))).toBe(true);
  });
});

describe("get_account_info", () => {
  it("returns email, balance and currency", async () => {
    const { client } = await connect();
    const result = await call(client, "get_account_info");
    expect(result.structuredContent).toEqual({ email: "demo@example.com", balance: 180.426684, currency: "INR" });
    expect(textOf(result)).toBe("Account demo@example.com: balance 180.426684 INR.");
  });

  it("works when Authkey omits the email", async () => {
    const { client } = await connect({ accountResponse: { success: true, currency: "USD", balance: 5 } });
    const result = await call(client, "get_account_info");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ balance: 5, currency: "USD" });
    expect(textOf(result)).toMatch(/email not reported/);
  });
});

describe("validate_authkey_credentials", () => {
  it("returns valid=true when Authkey accepts the key", async () => {
    const { client } = await connect();
    const result = await call(client, "validate_authkey_credentials");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ valid: true, message: "Authkey accepted the API key." });
  });

  it("returns valid=false (not an error) when Authkey rejects the key, including Authkey's reason", async () => {
    const { client } = await connect({ accountResponse: { success: false, message: "Invalid Authkey" } });
    const result = await call(client, "validate_authkey_credentials");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      valid: false,
      message: "Authkey did not accept the account credentials: Invalid Authkey",
    });
  });

  it("returns valid=false on an HTTP 401-style UNAUTHORIZED error", async () => {
    const failWith = new AppError("UNAUTHORIZED", "Authkey rejected the API key. Check that the account's Authkey is correct.");
    const { client } = await connect({ failWith });
    const result = await call(client, "validate_authkey_credentials");
    expect(result.structuredContent).toMatchObject({ valid: false });
  });

  it("fails with an error (validity unknown) when Authkey is unreachable", async () => {
    const failWith = new AppError("UPSTREAM_TIMEOUT", "Authkey did not respond in time. Please try again.");
    const { client } = await connect({ failWith });
    const result = await call(client, "validate_authkey_credentials");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("UPSTREAM_TIMEOUT");
  });
});

describe("parseAccountResponse", () => {
  it("accepts the documented response and a numeric-string balance", () => {
    expect(parseAccountResponse(MOCK_ACCOUNT_RESPONSE)).toEqual({ balance: 180.426684, currency: "INR", email: "demo@example.com" });
    expect(parseAccountResponse({ success: true, currency: "INR", balance: "12.5" })).toEqual({ balance: 12.5, currency: "INR" });
  });

  it("drops a malformed email instead of failing", () => {
    expect(parseAccountResponse({ success: true, currency: "INR", balance: 1, email: "not-an-email" })).toEqual({
      balance: 1,
      currency: "INR",
    });
  });

  it.each([
    ["missing currency", { success: true, balance: 1 }],
    ["non-numeric balance", { success: true, currency: "INR", balance: "abc" }],
    ["not an object", "<html>error</html>"],
    ["null", null],
  ])("rejects %s as UPSTREAM_ERROR", (_label, raw) => {
    let caught: unknown;
    try {
      parseAccountResponse(raw);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("UPSTREAM_ERROR");
  });
});
