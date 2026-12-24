import { afterEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "../src/mcp/server.js";
import { MockAuthkeyApi, MOCK_VALID_OTP, type MockAuthkeyOptions } from "../src/services/authkey.mock.js";
import { captureLogger } from "./helpers.js";

const textOf = (result: { content?: unknown }) =>
  ((result.content as Array<{ text?: string }> | undefined) ?? []).map((c) => c.text ?? "").join("\n");

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function connect(options: MockAuthkeyOptions = {}) {
  const { logger, lines } = captureLogger();
  const authkey = new MockAuthkeyApi(options);
  const server = createMcpServer({ transport: "stdio", logger, authkey });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "otp-test", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  return { client, authkey, lines };
}

/** Input validation failures may surface as a thrown protocol error or an isError result. */
async function callExpectingError(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  try {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
    return textOf(result);
  } catch (error) {
    return String(error);
  }
}

const SMS_ARGS = { channel: "sms", template_id: "1001", mobile: "9876543210", country_code: "91" };

describe("send_otp / verify_otp", () => {
  it("are discoverable with schemas, and send_otp is marked as a destructive, open-world write", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    const send = tools.find((t) => t.name === "send_otp");
    const verify = tools.find((t) => t.name === "verify_otp");
    expect(send?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    expect(send?.description).toMatch(/charged/);
    expect(send?.inputSchema.properties).toHaveProperty("channel");
    expect(verify?.outputSchema?.properties).toHaveProperty("valid");
  });

  it("sends an SMS OTP and returns a submitted status with a log_id", async () => {
    const { client, authkey } = await connect();
    const result = await client.callTool({ name: "send_otp", arguments: SMS_ARGS });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent as Record<string, string>;
    expect(out).toMatchObject({ status: "submitted", channel: "sms", recipient: "********3210", message: "Submitted Successfully" });
    expect(out.log_id).toMatch(/^[0-9a-f]{32}$/);
    expect(textOf(result)).toMatch(/delivery is not confirmed/);
    expect(authkey.calls[0]).toEqual({
      method: "sendOtp",
      input: { channel: "sms", templateId: "1001", mobile: "9876543210", countryCode: "91" },
    });
  });

  it("full flow: send, then verify the correct code", async () => {
    const { client } = await connect();
    const sent = await client.callTool({ name: "send_otp", arguments: SMS_ARGS });
    const logId = (sent.structuredContent as { log_id: string }).log_id;

    const ok = await client.callTool({ name: "verify_otp", arguments: { channel: "sms", otp: MOCK_VALID_OTP, log_id: logId } });
    expect(ok.structuredContent).toEqual({ valid: true, message: "Valid OTP" });

    const bad = await client.callTool({ name: "verify_otp", arguments: { channel: "sms", otp: "000000", log_id: logId } });
    expect(bad.isError).toBeFalsy(); // a wrong code is a normal answer, not a tool failure
    expect(bad.structuredContent).toEqual({ valid: false, message: "Invalid OTP" });
  });

  it("sends an email OTP using email + template, without mobile", async () => {
    const { client, authkey } = await connect();
    const result = await client.callTool({
      name: "send_otp",
      arguments: { channel: "email", template_id: "55", email: "jane.doe@example.com" },
    });
    expect(result.structuredContent).toMatchObject({ channel: "email", recipient: "ja***@example.com" });
    expect(authkey.calls[0]?.input).toEqual({ channel: "email", templateId: "55", email: "jane.doe@example.com" });
  });

  it.each([
    ["mobile missing for sms", { channel: "sms", template_id: "1", country_code: "91" }, /mobile/],
    ["email missing for email", { channel: "email", template_id: "1" }, /email/],
    ["'+' in mobile", { ...SMS_ARGS, mobile: "+919876543210" }, /mobile/i],
    ["invalid channel", { ...SMS_ARGS, channel: "fax" }, /channel/],
    ["bad country code", { ...SMS_ARGS, country_code: "+91" }, /country/i],
  ])("rejects invalid input: %s, without calling Authkey", async (_label, args, pattern) => {
    const { client, authkey } = await connect();
    const message = await callExpectingError(client, "send_otp", args);
    expect(message).toMatch(pattern);
    expect(authkey.calls).toHaveLength(0);
  });

  it("reports Authkey rejecting the send (no LogID) with Authkey's message", async () => {
    const { client } = await connect({ submitResponse: { Message: "Invalid template id" } });
    const result = await client.callTool({ name: "send_otp", arguments: SMS_ARGS });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Authkey did not accept the request: Invalid template id (code: UPSTREAM_ERROR)");
  });

  it("does not log the full recipient number", async () => {
    const { client, lines } = await connect();
    await client.callTool({ name: "send_otp", arguments: SMS_ARGS });
    expect(lines.join("\n")).not.toContain("9876543210");
  });
});
