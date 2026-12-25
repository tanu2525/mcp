import { afterEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "../src/mcp/server.js";
import { LiveAuthkeyApi } from "../src/services/authkey.live.js";
import { MockAuthkeyApi, type MockAuthkeyOptions } from "../src/services/authkey.mock.js";
import { parseMessageSubmitResponse } from "../src/services/authkey.service.js";
import { AppError } from "../src/utils/errors.js";
import { captureLogger } from "./helpers.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function connect(options: MockAuthkeyOptions = {}, authkey = new MockAuthkeyApi(options)) {
  const { logger, lines } = captureLogger();
  const server = createMcpServer({ transport: "stdio", logger, authkey });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "messaging-test", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  return { client, authkey, lines };
}

/** The user-facing message of the AppError a call throws. */
function publicError(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return e instanceof AppError ? e.publicMessage : String(e);
  }
  return "(no error)";
}

const textOf = (r: { content?: unknown }) =>
  ((r.content as Array<{ text?: string }> | undefined) ?? []).map((c) => c.text ?? "").join("\n");

const SMS = { mobile: "9876543210", country_code: "91", template_id: "1002", variables: { var1: "Asha" } };
const WA = { mobile: "9876543210", country_code: "91", template_id: "101", body_values: ["Asha", "ORD-7"] };

/** Calls that send something; template lookups are left out. */
const sends = (authkey: MockAuthkeyApi) => authkey.calls.filter((c) => c.method !== "listTemplates");

describe("messaging tools: discovery", () => {
  it("registers send tools as non-read-only and destructive", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    for (const name of ["send_sms", "send_whatsapp_template", "send_whatsapp"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true });
      expect(tool?.description, name).toMatch(/charged/);
    }
  });
});

describe("send_sms", () => {
  it("submits one templated SMS and reports 'submitted', not delivered", async () => {
    const { client, authkey, lines } = await connect();
    const r = await client.callTool({ name: "send_sms", arguments: SMS });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ status: "submitted", channel: "sms", recipient: "********3210" });
    expect((r.structuredContent as { log_id: string }).log_id).toMatch(/^[a-f0-9]{32}$/);
    expect(textOf(r)).toMatch(/not delivered/);
    expect(authkey.calls).toEqual([
      { method: "listTemplates", input: "sms" },
      { method: "sendSms", input: { mobile: "9876543210", countryCode: "91", templateId: "1002", variables: { var1: "Asha" } } },
    ]);
    expect(r.structuredContent).toMatchObject({
      template: "order_update (1002)",
      preview: "Dear Asha, your order has shipped. - DEMO",
    });
    // logs carry variable NAMES only, never values or the full number
    const log = lines.join("\n");
    expect(log).toContain("message_submitted");
    expect(log).not.toContain("Asha");
    expect(log).not.toContain("9876543210");
  });

  it("rejects bad input before calling Authkey", async () => {
    const { client, authkey } = await connect();
    const bad = [
      { ...SMS, mobile: "+91 98765" },
      { ...SMS, country_code: "+91" },
      { ...SMS, template_id: "bad id!" },
      { ...SMS, variables: { authkey: "x" } },
      { ...SMS, variables: { mobile: "123" } },
      { ...SMS, variables: { fb1: "1" } },
      { ...SMS, variables: { "1bad": "x" } },
      { ...SMS, variables: { var1: "x".repeat(501) } },
    ];
    for (const args of bad) {
      const r = await client.callTool({ name: "send_sms", arguments: args });
      expect(r.isError, JSON.stringify(args).slice(0, 80)).toBe(true);
    }
    expect(sends(authkey)).toEqual([]);
  });

  it("reports Authkey's refusal as an error", async () => {
    const { client } = await connect({ messageResponse: { status: "error", Message: "Invalid template" } });
    const r = await client.callTool({ name: "send_sms", arguments: SMS });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe("Authkey did not accept the message: Invalid template (code: UPSTREAM_ERROR)");
  });
});

describe("duplicate-send guard", () => {
  it("blocks an identical repeat, allows it with confirm_duplicate, and allows a different message", async () => {
    const { client, authkey } = await connect();
    expect((await client.callTool({ name: "send_sms", arguments: SMS })).isError).toBeFalsy();

    const repeat = await client.callTool({ name: "send_sms", arguments: SMS });
    expect(repeat.isError).toBe(true);
    expect(textOf(repeat)).toMatch(/already submitted .* confirm_duplicate/);

    const other = await client.callTool({ name: "send_sms", arguments: { ...SMS, variables: { var1: "Ravi" } } });
    expect(other.isError).toBeFalsy();

    const forced = await client.callTool({ name: "send_sms", arguments: { ...SMS, confirm_duplicate: true } });
    expect(forced.isError).toBeFalsy();
    expect(sends(authkey).map((c) => c.method)).toEqual(["sendSms", "sendSms", "sendSms"]);
  });

  it("lets a retry through after a definite refusal, but not after an unknown outcome", async () => {
    const refused = await connect({ messageResponse: { success: false, message: "Insufficient balance" } });
    await refused.client.callTool({ name: "send_sms", arguments: SMS });
    await refused.client.callTool({ name: "send_sms", arguments: SMS });
    expect(sends(refused.authkey)).toHaveLength(2);
    await close?.();

    const timedOut = await connect({ failSendsWith: new AppError("UPSTREAM_TIMEOUT", "Authkey did not respond in time.") });
    await timedOut.client.callTool({ name: "send_sms", arguments: SMS });
    const retry = await timedOut.client.callTool({ name: "send_sms", arguments: SMS });
    expect(textOf(retry)).toMatch(/already submitted/);
    expect(sends(timedOut.authkey)).toHaveLength(1);
  });

  it("keeps accounts separate", async () => {
    const a = new MockAuthkeyApi();
    const first = await connect({}, a);
    await first.client.callTool({ name: "send_sms", arguments: SMS });
    await close?.();
    const second = await connect();
    expect((await second.client.callTool({ name: "send_sms", arguments: SMS })).isError).toBeFalsy();
  });
});

describe("send_whatsapp_template", () => {
  it("maps body_values to positional bodyValues", async () => {
    const { client, authkey } = await connect();
    const r = await client.callTool({ name: "send_whatsapp_template", arguments: WA });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ status: "submitted", channel: "whatsapp" });
    expect(sends(authkey)[0]).toEqual({
      method: "sendWhatsappTemplate",
      input: { mobile: "9876543210", countryCode: "91", templateId: "101", bodyValues: { "1": "Asha", "2": "ORD-7" } },
    });
  });

  it("sends a media header when given", async () => {
    const { client, authkey } = await connect();
    await client.callTool({
      name: "send_whatsapp_template",
      arguments: { ...WA, header_media_url: "https://example.com/invoice.pdf", header_file_name: "Invoice 7" },
    });
    expect(sends(authkey)[0]?.input).toMatchObject({ header: { url: "https://example.com/invoice.pdf", fileName: "Invoice 7" } });
  });

  it("rejects http URLs, a file name without media, and empty values", async () => {
    const { client, authkey } = await connect();
    for (const args of [
      { ...WA, header_media_url: "http://example.com/a.jpg" },
      { ...WA, header_file_name: "x" },
      { ...WA, body_values: [""] },
    ]) {
      expect((await client.callTool({ name: "send_whatsapp_template", arguments: args })).isError).toBe(true);
    }
    expect(sends(authkey)).toEqual([]);
  });
});

describe("send_whatsapp (free-form)", () => {
  const base = { mobile: "9876543210", country_code: "91", brand_number: "919999999999" };

  it("sends text with the full international number", async () => {
    const { client, authkey } = await connect();
    const r = await client.callTool({ name: "send_whatsapp", arguments: { ...base, message_type: "text", text: "Hello" } });
    expect(r.isError).toBeFalsy();
    expect(authkey.calls[0]?.input).toEqual({
      mobile: "919876543210",
      brandNumber: "919999999999",
      content: { type: "text", text: "Hello" },
    });
  });

  it("sends media and location", async () => {
    const { client, authkey } = await connect();
    await client.callTool({
      name: "send_whatsapp",
      arguments: { ...base, message_type: "image", media_url: "https://example.com/a.png", caption: "Hi" },
    });
    await client.callTool({
      name: "send_whatsapp",
      arguments: { ...base, message_type: "location", latitude: 28.55, longitude: 77.25, location_name: "Office" },
    });
    expect(authkey.calls.map((c) => (c.input as { content: unknown }).content)).toEqual([
      { type: "image", mediaUrl: "https://example.com/a.png", caption: "Hi" },
      { type: "location", latitude: 28.55, longitude: 77.25, name: "Office" },
    ]);
  });

  it("requires the field each message type needs", async () => {
    const { client, authkey } = await connect();
    for (const args of [
      { ...base, message_type: "text" },
      { ...base, message_type: "image" },
      { ...base, message_type: "location", latitude: 1 },
      { ...base, brand_number: "123", message_type: "text", text: "x" },
    ]) {
      expect((await client.callTool({ name: "send_whatsapp", arguments: args })).isError, JSON.stringify(args)).toBe(true);
    }
    expect(sends(authkey)).toEqual([]);
  });
});

describe("parseMessageSubmitResponse", () => {
  it("accepts documented and common success shapes", () => {
    expect(parseMessageSubmitResponse({ LogID: "abc12345", Message: "Submitted Successfully" })).toEqual({
      logId: "abc12345",
      message: "Submitted Successfully",
    });
    expect(parseMessageSubmitResponse({ status: "Success", code: 200, LogID: "x1", Message: "Submitted Successfully" }).logId).toBe("x1");
    expect(parseMessageSubmitResponse({ success: true })).toEqual({ message: "Submitted" });
    expect(parseMessageSubmitResponse("Message queued")).toEqual({ message: "Message queued" });
  });

  it("treats explicit failures as 'did not accept'", () => {
    for (const raw of [{ success: false }, { status: false, message: "x" }, { status: "error" }, { Message: "Invalid mobile" }, "Template not approved"]) {
      expect(publicError(() => parseMessageSubmitResponse(raw)), JSON.stringify(raw)).toMatch(/did not accept/);
    }
  });

  it("says the message MAY have been sent when the response is unrecognised", () => {
    for (const raw of [{}, { foo: 1 }, "", 42]) {
      expect(publicError(() => parseMessageSubmitResponse(raw)), JSON.stringify(raw)).toMatch(/MAY have been sent/);
    }
  });
});

describe("LiveAuthkeyApi send requests", () => {
  const KEY = "TESTKEY_send_SECRET";

  function live(respond: () => Response) {
    const { logger, lines } = captureLogger();
    const requests: Array<{ url: URL; init: RequestInit }> = [];
    const api = new LiveAuthkeyApi({
      apiKey: KEY,
      logger,
      timeoutMs: 5000,
      apiBaseUrl: "https://api.authkey.io",
      consoleBaseUrl: "https://console.authkey.io",
      webBaseUrl: "https://authkey.io",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: new URL(String(input)), init: init ?? {} });
        return respond();
      }) as typeof fetch,
    });
    return { api, requests, lines };
  }
  const ok = () => new Response(JSON.stringify({ LogID: "f".repeat(32), Message: "Submitted Successfully" }));

  it("sendSms: GET api.authkey.io/request with sid and template variables", async () => {
    const { api, requests } = live(ok);
    await api.sendSms({ mobile: "9876543210", countryCode: "91", templateId: "1001", variables: { var1: "Asha" } });
    const { url, init } = requests[0]!;
    expect(init.method).toBe("GET");
    expect(url.origin + url.pathname).toBe("https://api.authkey.io/request");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      authkey: KEY,
      var1: "Asha",
      mobile: "9876543210",
      country_code: "91",
      sid: "1001",
    });
  });

  it("sendWhatsappTemplate: POST authkey.io/restapi/requestjson.php, key only in the Authorization header", async () => {
    const { api, requests, lines } = live(ok);
    await api.sendWhatsappTemplate({
      mobile: "9876543210",
      countryCode: "91",
      templateId: "169",
      bodyValues: { "1": "Asha" },
      header: { url: "https://example.com/i.pdf", fileName: "Invoice" },
    });
    const { url, init } = requests[0]!;
    expect(url.href).toBe("https://authkey.io/restapi/requestjson.php");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${KEY}`);
    expect(JSON.parse(String(init.body))).toEqual({
      country_code: "91",
      mobile: "9876543210",
      wid: "169",
      type: "media",
      bodyValues: { "1": "Asha" },
      headerValues: { headerData: "https://example.com/i.pdf", headerFileName: "Invoice" },
    });
    expect(String(init.body)).not.toContain(KEY);
    expect(lines.join("\n")).not.toContain(KEY);
  });

  it("sendWhatsappTemplate without media is a 'text' send with no header", async () => {
    const { api, requests } = live(ok);
    await api.sendWhatsappTemplate({ mobile: "1234567", countryCode: "1", templateId: "5", bodyValues: {} });
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual({ country_code: "1", mobile: "1234567", wid: "5", type: "text" });
  });

  it("sendWhatsappMessage: POST console.authkey.io/restapi/convjson.php with the documented fields", async () => {
    const { api, requests } = live(ok);
    await api.sendWhatsappMessage({ mobile: "919876543210", brandNumber: "919999999999", content: { type: "text", text: "Hi" } });
    await api.sendWhatsappMessage({
      mobile: "919876543210",
      brandNumber: "919999999999",
      content: { type: "location", latitude: 45.1, longitude: -123.4, name: "HQ", address: "Delhi" },
    });
    expect(requests[0]!.url.href).toBe("https://console.authkey.io/restapi/convjson.php");
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual({
      mobile: "919876543210",
      brand_number: "919999999999",
      message_type: "text",
      message: "Hi",
    });
    expect(JSON.parse(String(requests[1]!.init.body))).toEqual({
      mobile: "919876543210",
      brand_number: "919999999999",
      message_type: "location",
      latitude: "45.1",
      longitude: "-123.4",
      name: "HQ",
      address: "Delhi",
    });
  });

  it("accepts a plain-text success body and rejects a plain-text error", async () => {
    const accepted = live(() => new Response("Submitted Successfully"));
    await expect(accepted.api.sendSms({ mobile: "9876543210", countryCode: "91", templateId: "1", variables: {} })).resolves.toEqual({
      message: "Submitted Successfully",
    });
    const refused = live(() => new Response("Invalid authkey"));
    const error = await refused.api.sendSms({ mobile: "9876543210", countryCode: "91", templateId: "1", variables: {} }).catch((e: unknown) => e);
    expect((error as AppError).publicMessage).toBe("Authkey did not accept the message: Invalid authkey");
  });
});
