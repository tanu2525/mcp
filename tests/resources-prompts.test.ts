import { afterEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { MAX_CAMPAIGN_RECIPIENTS } from "../src/mcp/prompts/index.js";
import { createMcpServer } from "../src/mcp/server.js";
import { MockAuthkeyApi, type MockAuthkeyOptions } from "../src/services/authkey.mock.js";
import { AppError } from "../src/utils/errors.js";
import { captureLogger } from "./helpers.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function connect(options: MockAuthkeyOptions = {}, scopes?: string[]) {
  const { logger, lines } = captureLogger();
  const authkey = new MockAuthkeyApi(options);
  const server = createMcpServer({ transport: "stdio", logger, authkey, ...(scopes ? { scopes } : {}) });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "resources-prompts-test", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  return { client, authkey, lines };
}

const jsonOf = (r: { contents: Array<{ text?: string; mimeType?: string }> }) => {
  expect(r.contents[0]?.mimeType).toBe("application/json");
  return JSON.parse(r.contents[0]?.text ?? "null") as Record<string, unknown>;
};

const promptText = (r: { messages: Array<{ content: unknown }> }) => (r.messages[0]?.content as { text: string }).text;

describe("resources", () => {
  it("lists balance, profile and one templates resource per channel", async () => {
    const { client } = await connect();
    const uris = (await client.listResources()).resources.map((r) => r.uri).sort();
    expect(uris).toEqual([
      "authkey://account/balance",
      "authkey://account/profile",
      "authkey://templates/email",
      "authkey://templates/rcs",
      "authkey://templates/sms",
      "authkey://templates/voice",
      "authkey://templates/whatsapp",
    ]);
    const templates = (await client.listResourceTemplates()).resourceTemplates;
    expect(templates.map((t) => t.uriTemplate)).toEqual(["authkey://templates/{channel}"]);
  });

  it("reads balance and profile from the connected account", async () => {
    const { client } = await connect();
    expect(jsonOf(await client.readResource({ uri: "authkey://account/balance" }))).toEqual({ balance: 180.426684, currency: "INR" });
    expect(jsonOf(await client.readResource({ uri: "authkey://account/profile" }))).toEqual({
      email: "demo@example.com",
      balance: 180.426684,
      currency: "INR",
    });
  });

  it("reads templates with the values each one needs", async () => {
    const { client } = await connect();
    const wa = jsonOf(await client.readResource({ uri: "authkey://templates/whatsapp" }));
    expect(wa).toMatchObject({ channel: "whatsapp", total: 2 });
    expect((wa.templates as unknown[])[0]).toMatchObject({ id: "101", required_values: ["1", "2"], status: "approved" });
    const sms = jsonOf(await client.readResource({ uri: "authkey://templates/sms" }));
    expect(sms.templates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "1001", otp_template: true }),
        expect.objectContaining({ id: "1002", required_values: ["var1"] }),
      ]),
    );
    const rcs = jsonOf(await client.readResource({ uri: "authkey://templates/rcs" }));
    expect((rcs.templates as unknown[])[0]).toMatchObject({ id: "promo_card", required_values: ["name"], sender_id: "69089f56a34077bfc4bb928e" });
  });

  it("returns safe errors", async () => {
    const { client } = await connect();
    await expect(client.readResource({ uri: "authkey://templates/fax" })).rejects.toThrow(/Unknown channel "fax"/);
    await close?.();

    const failing = await connect({ failWith: new AppError("UNAUTHORIZED", "Authkey rejected the API key.", { internalMessage: "SECRET-INTERNAL" }) });
    const err = await failing.client.readResource({ uri: "authkey://account/balance" }).catch((e: Error) => e.message);
    expect(err).toContain("Authkey rejected the API key. (code: UNAUTHORIZED)");
    expect(err).not.toContain("SECRET-INTERNAL");
  });

  it("are not offered to a connection without read access", async () => {
    const { client } = await connect({}, ["authkey:send"]);
    const listed = await client.listResources().then((r) => r.resources.length, () => 0);
    expect(listed).toBe(0);
    await expect(client.readResource({ uri: "authkey://account/balance" })).rejects.toThrow();
  });
});

describe("prompts", () => {
  it("lists the five prompts", async () => {
    const { client } = await connect();
    expect((await client.listPrompts()).prompts.map((p) => p.name).sort()).toEqual([
      "analyze_delivery_failures",
      "create_whatsapp_campaign",
      "prepare_customer_followup",
      "send_customer_notification",
      "send_order_confirmation",
    ]);
  });

  it("send_customer_notification points at the right tools and the safety rules", async () => {
    const { client } = await connect();
    const text = promptText(
      await client.getPrompt({ name: "send_customer_notification", arguments: { channel: "sms", recipient: "919876543210", purpose: "payment received" } }),
    );
    expect(text).toContain('get_templates with channel "sms"');
    expect(text).toContain("get_template");
    expect(text).toContain("send_sms");
    expect(text).toContain("SUBMITTED");
    expect(text).toContain("explicit OK");
    const email = promptText(
      await client.getPrompt({ name: "send_customer_notification", arguments: { channel: "email", recipient: "a@b.co", purpose: "welcome" } }),
    );
    expect(email).toContain("send_email");
  });

  it("create_whatsapp_campaign numbers and dedupes recipients and caps the list", async () => {
    const { client } = await connect();
    const text = promptText(
      await client.getPrompt({
        name: "create_whatsapp_campaign",
        arguments: { goal: "Diwali offer", recipients: "919800000001, 919800000002\n919800000001" },
      }),
    );
    expect(text).toContain("for 2 recipient(s)");
    expect(text).toMatch(/1\. 919800000001\n2\. 919800000002\n/);
    expect(text).toContain("create_whatsapp_campaign once per country code");
    expect(text).toContain("Do not send to anyone outside the numbered list");

    const tooMany = Array.from({ length: MAX_CAMPAIGN_RECIPIENTS + 1 }, (_, i) => String(919800000000 + i)).join(",");
    await expect(client.getPrompt({ name: "create_whatsapp_campaign", arguments: { goal: "x offer", recipients: tooMany } })).rejects.toThrow();
  });

  it("send_order_confirmation defaults to WhatsApp", async () => {
    const { client } = await connect();
    const text = promptText(
      await client.getPrompt({ name: "send_order_confirmation", arguments: { customer_name: "Asha", order_id: "ORD-7", recipient: "919876543210" } }),
    );
    expect(text).toContain("on whatsapp");
    expect(text).toContain("send_whatsapp_template");
    expect(text).toContain("never make one up");
  });

  it("analyze_delivery_failures is honest about the missing per-message status API", async () => {
    const { client } = await connect();
    const text = promptText(await client.getPrompt({ name: "analyze_delivery_failures", arguments: { channel: "whatsapp" } }));
    expect(text).toContain("no per-message delivery status");
    expect(text).toContain("check_balance");
    expect(text).toContain("validate_authkey_credentials");
    expect(text).toContain("Do not send any test message");
  });

  it("prepare_customer_followup treats the message as a draft until the user says yes", async () => {
    const { client } = await connect();
    const text = promptText(
      await client.getPrompt({ name: "prepare_customer_followup", arguments: { customer_name: "Asha", context: "asked about pricing" } }),
    );
    expect(text).toContain("Ask the user for the recipient");
    expect(text).toContain("draft until they say yes");
  });

  it("refuses invalid arguments", async () => {
    const { client } = await connect();
    await expect(client.getPrompt({ name: "send_customer_notification", arguments: { channel: "fax", recipient: "1", purpose: "x" } })).rejects.toThrow();
  });
});
