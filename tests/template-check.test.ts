import { afterEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "../src/mcp/server.js";
import { MockAuthkeyApi, type MockAuthkeyOptions } from "../src/services/authkey.mock.js";
import { captureLogger } from "./helpers.js";

/**
 * Every template send looks the template up and checks the values against its
 * placeholders BEFORE anything is sent; get_template shows one template in full.
 */

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function connect(options: MockAuthkeyOptions = {}) {
  const { logger } = captureLogger();
  const authkey = new MockAuthkeyApi(options);
  const server = createMcpServer({ transport: "stdio", logger, authkey });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "template-check-test", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  return { client, authkey };
}

const sends = (authkey: MockAuthkeyApi) => authkey.calls.filter((c) => c.method !== "listTemplates");
const textOf = (r: { content?: unknown }) =>
  ((r.content as Array<{ text?: string }> | undefined) ?? []).map((c) => c.text ?? "").join("\n");

const PHONE = { mobile: "9876543210", country_code: "91" };

describe("template check before sending", () => {
  it("refuses a template that does not exist in the account", async () => {
    const { client, authkey } = await connect();
    for (const [name, args] of [
      ["send_sms", { ...PHONE, template_id: "9999", variables: {} }],
      ["send_whatsapp_template", { ...PHONE, template_id: "9999" }],
      ["send_email", { email: "a@b.co", template_id: "9999" }],
      ["send_voice", { ...PHONE, template_id: "9999" }],
      ["send_rcs", { ...PHONE, template_name: "nope" }],
    ] as const) {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError, name).toBe(true);
      expect(textOf(r), name).toMatch(/was found in this Authkey account.*get_templates/);
    }
    expect(sends(authkey)).toEqual([]);
  });

  it("names missing and misspelled variables", async () => {
    const { client, authkey } = await connect();
    const missing = await client.callTool({ name: "send_sms", arguments: { ...PHONE, template_id: "1002" } });
    expect(textOf(missing)).toMatch(/needs these variables: var1\. Missing or empty: var1\./);

    const typo = await client.callTool({ name: "send_sms", arguments: { ...PHONE, template_id: "1002", variables: { Var1: "Asha" } } });
    expect(textOf(typo)).toMatch(/Missing or empty: var1\. Not in the template: Var1\./);

    const empty = await client.callTool({ name: "send_voice", arguments: { ...PHONE, template_id: "302", variables: { name: " " } } });
    expect(textOf(empty)).toMatch(/Missing or empty: name/);

    const rcs = await client.callTool({ name: "send_rcs", arguments: { ...PHONE, template_name: "promo_card", variables: {} } });
    expect(textOf(rcs)).toMatch(/needs these variables: name/);
    expect(sends(authkey)).toEqual([]);
  });

  it("checks the number of WhatsApp values", async () => {
    const { client, authkey } = await connect();
    const r = await client.callTool({ name: "send_whatsapp_template", arguments: { ...PHONE, template_id: "101", body_values: ["Asha"] } });
    expect(textOf(r)).toMatch(/has 2 body variable\(s\) \(\{\{1\}\}, \{\{2\}\}\) but 1 value\(s\) were given/);
    expect(sends(authkey)).toEqual([]);

    const ok = await client.callTool({
      name: "send_whatsapp_template",
      arguments: { ...PHONE, template_id: "101", body_values: ["Asha", "ORD-7"] },
    });
    expect(ok.structuredContent).toMatchObject({ preview: "Hi Asha, your order ORD-7 is confirmed." });
  });

  it("fills the email username from name and refuses OTP templates outside send_otp", async () => {
    const { client, authkey } = await connect();
    const r = await client.callTool({
      name: "send_email",
      arguments: { email: "a@b.co", template_id: "201", name: "Asha", variables: { order_id: "ORD-7" } },
    });
    expect(r.structuredContent).toMatchObject({ preview: "Welcome Asha! Your order ORD-7 is confirmed." });

    const otp = await client.callTool({ name: "send_sms", arguments: { ...PHONE, template_id: "1001" } });
    expect(textOf(otp)).toMatch(/is an OTP template.*send_otp \(channel sms\)/);
    expect(sends(authkey).map((c) => c.method)).toEqual(["sendEmail"]);
  });

  it("refuses templates whose status says they cannot be sent", async () => {
    const { client, authkey } = await connect({
      templatesResponse: { sms: { data: [{ sid: "7", temp_name: "promo", temp_body: "Hi", status: "Rejected" }] } },
    });
    const r = await client.callTool({ name: "send_sms", arguments: { ...PHONE, template_id: "7" } });
    expect(textOf(r)).toMatch(/has status "Rejected".*cannot be sent until it is approved/);
    expect(sends(authkey)).toEqual([]);
  });

  it("only checks existence when Authkey returns no template text", async () => {
    const { client, authkey } = await connect({ templatesResponse: { sms: { data: [{ sid: "8", temp_name: "no_body" }] } } });
    const r = await client.callTool({ name: "send_sms", arguments: { ...PHONE, template_id: "8", variables: { x: "1" } } });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).not.toHaveProperty("preview");
    expect(sends(authkey)).toHaveLength(1);
  });

  it("stops before sending when the template list cannot be read", async () => {
    const { client, authkey } = await connect({ templatesResponse: { sms: { success: false, message: "Invalid key" } } });
    const r = await client.callTool({ name: "send_sms", arguments: { ...PHONE, template_id: "1002", variables: { var1: "A" } } });
    expect(r.isError).toBe(true);
    expect(sends(authkey)).toEqual([]);
  });
});

describe("RCS [ ] placeholders", () => {
  it("reads [name] variables, checks them and fills the preview", async () => {
    const { client, authkey } = await connect({
      templatesResponse: {
        rcs: { data: [{ temp_name: "offer", temp_body: "Hi [name], use [code] by [date]. {#x#}", sender_id: "S1" }] },
      },
    });
    const t = await client.callTool({ name: "get_template", arguments: { channel: "rcs", template_id: "offer" } });
    expect(t.structuredContent).toMatchObject({ variables: ["[name]", "[code]", "[date]", "{#x#}"], required_values: ["name", "code", "date", "x"] });

    const missing = await client.callTool({
      name: "send_rcs",
      arguments: { ...PHONE, template_name: "offer", variables: { name: "Asha", code: "SAVE10", x: "1" } },
    });
    expect(textOf(missing)).toMatch(/Missing or empty: date/);

    const r = await client.callTool({
      name: "send_rcs",
      arguments: { ...PHONE, template_name: "offer", variables: { name: "Asha", code: "SAVE10", date: "Friday", x: "1" } },
    });
    expect(r.structuredContent).toMatchObject({ preview: "Hi Asha, use SAVE10 by Friday. 1" });
    expect(sends(authkey)[0]?.input).toMatchObject({ senderId: "S1", variables: { name: "Asha", code: "SAVE10", date: "Friday", x: "1" } });
  });

  it("does not treat [ ] as variables on other channels", async () => {
    const { client } = await connect({ templatesResponse: { sms: { data: [{ sid: "5", temp_name: "t", temp_body: "Code [A1] for {#name#}" }] } } });
    const t = await client.callTool({ name: "get_template", arguments: { channel: "sms", template_id: "5" } });
    expect(t.structuredContent).toMatchObject({ required_values: ["name"] });
  });
});

describe("get_template", () => {
  type Out = Record<string, unknown>;
  const out = (r: { structuredContent?: unknown }) => r.structuredContent as Out;

  it("is read-only and needs channel and template_id", async () => {
    const { client } = await connect();
    const tool = (await client.listTools()).tools.find((t) => t.name === "get_template");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tool?.inputSchema.required).toEqual(["channel", "template_id"]);
  });

  it("returns the template content and what it needs, for every channel", async () => {
    const { client, authkey } = await connect();
    const cases = [
      ["whatsapp", "101", ["1", "2"], /send_whatsapp_template .* body_values \[value for \{\{1\}\}, value for \{\{2\}\}\]/],
      ["sms", "1002", ["var1"], /send_sms with template_id "1002" and variables \{ "var1": "\.\.\." \}/],
      ["email", "201", ["order_id"], /send_email .* variables \{ "order_id": "\.\.\." \}/],
      ["voice", "302", ["name"], /send_voice with template_id "302"/],
      ["rcs", "promo_card", ["name"], /send_rcs with template_name "promo_card", sender_id "69089f56a34077bfc4bb928e"/],
    ] as const;
    for (const [channel, id, required, how] of cases) {
      const r = await client.callTool({ name: "get_template", arguments: { channel, template_id: id } });
      expect(r.isError, channel).toBeFalsy();
      expect(out(r).body, channel).toEqual(expect.any(String));
      expect(out(r).required_values, channel).toEqual(required);
      expect(out(r).how_to_send, channel).toMatch(how);
      expect(textOf(r), channel).toContain(out(r).body as string);
    }
    expect(sends(authkey)).toEqual([]);
  });

  it("previews the filled message and reports problems without sending", async () => {
    const { client, authkey } = await connect();
    const good = await client.callTool({
      name: "get_template",
      arguments: { channel: "whatsapp", template_id: "101", values: { "1": "Asha", "2": "ORD-7" } },
    });
    expect(out(good)).toMatchObject({ preview: "Hi Asha, your order ORD-7 is confirmed." });
    expect(out(good)).not.toHaveProperty("preview_problem");

    const partial = await client.callTool({
      name: "get_template",
      arguments: { channel: "email", template_id: "201", values: { order_id: "ORD-7" } },
    });
    expect(out(partial)).toMatchObject({ preview: "Welcome {#username#}! Your order ORD-7 is confirmed." });

    const bad = await client.callTool({ name: "get_template", arguments: { channel: "sms", template_id: "1002", values: { name: "A" } } });
    expect(out(bad).preview_problem).toMatch(/Missing or empty: var1/);
    expect(sends(authkey)).toEqual([]);
  });

  it("marks OTP templates and reports unknown IDs", async () => {
    const { client } = await connect();
    const otp = await client.callTool({ name: "get_template", arguments: { channel: "sms", template_id: "1001" } });
    expect(out(otp)).toMatchObject({ auto_filled: ["2fa"], required_values: [] });
    expect(out(otp).how_to_send).toMatch(/send_otp \(channel sms\)/);

    const missing = await client.callTool({ name: "get_template", arguments: { channel: "voice", template_id: "404" } });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toMatch(/No voice template with ID "404"/);
  });
});
