import { afterEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { consoleLoginFor } from "../src/config/env.js";
import { createMcpServer } from "../src/mcp/server.js";
import type { SendLimits } from "../src/mcp/tools/send-guard.js";
import { LiveAuthkeyApi } from "../src/services/authkey.live.js";
import { MockAuthkeyApi, type MockAuthkeyOptions } from "../src/services/authkey.mock.js";
import { parseConsoleReport } from "../src/services/authkey.service.js";
import { captureLogger, testEnv } from "./helpers.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

const TEMPLATES = {
  whatsapp: {
    data: [
      { wid: "500", temp_name: "plain", temp_body: "Big sale today" },
      { wid: "501", temp_name: "vars", temp_body: "Hi {{1}}" },
      { wid: "502", temp_name: "code", temp_body: "Code {#2fa#}" },
      { wid: "503", temp_name: "no_text" },
    ],
  },
  sms: { data: [{ sid: "600", temp_name: "ship", temp_body: "Dear {#name#}, shipped" }, { sid: "601", temp_name: "otp", temp_body: "{#2fa#}" }] },
};
const CAMPAIGN = {
  template_id: "500",
  country_code: "91",
  recipients: [{ mobile: "9000000001" }, { mobile: "9000000002" }],
  confirmed: true,
};
const SMS_CAMPAIGN = {
  template_id: "600",
  sender_id: "DEMOID",
  entity_id: "1101234567890",
  dlt_template_id: "1107123456789",
  country_code: "91",
  recipients: [{ mobile: "9000000001", variables: { name: "Asha" } }, { mobile: "9000000002", variables: { name: "Ravi" } }],
  confirmed: true,
};
const DAY = { date_from: "2026-12-29", date_to: "2026-12-29" };

async function connect(options: MockAuthkeyOptions = {}, sendLimits?: SendLimits) {
  const { logger, lines } = captureLogger();
  const authkey = new MockAuthkeyApi({ templatesResponse: TEMPLATES, ...options });
  const server = createMcpServer({ transport: "stdio", logger, authkey, ...(sendLimits ? { sendLimits } : {}) });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "campaign-test", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    return { ...r, text: (r.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n") };
  };
  const created = () => authkey.calls.filter((c) => c.method.startsWith("sendBulk"));
  return { call, created, lines };
}

describe("create_whatsapp_campaign", () => {
  it("creates one campaign and never logs the numbers", async () => {
    const { call, created, lines } = await connect();
    const r = await call("create_whatsapp_campaign", CAMPAIGN);
    expect(r.structuredContent).toMatchObject({ status: "submitted", recipient: "2 recipients", preview: "Big sale today" });
    expect(created()).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("9000000001");
  });

  it("needs confirmation and unique numbers", async () => {
    const { call, created } = await connect();
    for (const bad of [
      { confirmed: false },
      { recipients: [{ mobile: "9000000001" }, { mobile: "9000000001" }] },
      { recipients: [] },
      { recipients: Array.from({ length: 201 }, (_, i) => ({ mobile: String(9000000000 + i) })) },
    ]) {
      expect((await call("create_whatsapp_campaign", { ...CAMPAIGN, ...bad })).isError).toBe(true);
    }
    expect(created()).toHaveLength(0);
  });

  it("refuses templates with variables, OTP templates, unreadable and unknown templates", async () => {
    const { call, created } = await connect();
    for (const template_id of ["501", "502", "503", "999"]) {
      expect((await call("create_whatsapp_campaign", { ...CAMPAIGN, template_id })).isError, template_id).toBe(true);
    }
    expect(created()).toHaveLength(0);
  });

  it("blocks the same campaign again, even reordered", async () => {
    const { call, created } = await connect();
    await call("create_whatsapp_campaign", CAMPAIGN);
    const again = await call("create_whatsapp_campaign", { ...CAMPAIGN, recipients: [...CAMPAIGN.recipients].reverse() });
    expect(again.text).toMatch(/already submitted/);
    expect(created()).toHaveLength(1);
  });

  it("counts every recipient against the day limit, and gives refused units back", async () => {
    const { call, created } = await connect({}, { perMinute: 30, perDay: 3 });
    const recipients = ["9000000001", "9000000002", "9000000003", "9000000004"].map((mobile) => ({ mobile }));
    expect((await call("create_whatsapp_campaign", { ...CAMPAIGN, recipients })).text).toMatch(/4 recipients would exceed.*\(0 used\)/);
    expect((await call("create_whatsapp_campaign", CAMPAIGN)).isError).toBeFalsy();
    expect((await call("create_whatsapp_campaign", { ...CAMPAIGN, recipients: recipients.slice(2) })).isError).toBe(true);
    expect(created()).toHaveLength(1);
  });

  it("passes each recipient's own values, and sends nothing if one is wrong", async () => {
    const { call, created } = await connect();
    const good = [{ mobile: "9000000001", body_values: ["Asha"] }, { mobile: "9000000002", body_values: ["Ravi"] }];
    const bad = await call("create_whatsapp_campaign", { ...CAMPAIGN, template_id: "501", recipients: [good[0], { mobile: "9000000002" }] });
    expect(bad.text).toMatch(/Nothing was sent. Recipient #2/);
    expect(created()).toHaveLength(0);
    const r = await call("create_whatsapp_campaign", { ...CAMPAIGN, template_id: "501", recipients: good });
    expect(r.structuredContent).toMatchObject({ preview: "Hi Asha (first of 2 recipients)" });
    expect(created()[0]!.input).toMatchObject({
      recipients: [{ mobile: "9000000001", bodyValues: { "1": "Asha" } }, { mobile: "9000000002", bodyValues: { "1": "Ravi" } }],
    });
  });
});

describe("create_sms_campaign", () => {
  it("sends the filled-in text to each number", async () => {
    const { call, created } = await connect();
    const r = await call("create_sms_campaign", SMS_CAMPAIGN);
    expect(r.structuredContent).toMatchObject({ status: "submitted", channel: "sms", recipient: "2 recipients" });
    expect(created()[0]!.input).toMatchObject({
      messages: [{ mobile: "9000000001", text: "Dear Asha, shipped" }, { mobile: "9000000002", text: "Dear Ravi, shipped" }],
    });
  });

  it("refuses missing values, OTP templates and missing DLT IDs", async () => {
    const { call, created } = await connect();
    for (const bad of [{ recipients: [{ mobile: "9000000001" }] }, { template_id: "601" }, { entity_id: undefined }, { dlt_template_id: "abc" }]) {
      expect((await call("create_sms_campaign", { ...SMS_CAMPAIGN, ...bad })).isError).toBe(true);
    }
    expect(created()).toHaveLength(0);
  });
});

describe("reports", () => {
  it("returns totals", async () => {
    const { call } = await connect();
    const report = await call("get_message_report", { channel: "whatsapp", ...DAY });
    expect(report.structuredContent).toMatchObject({ totals: { total: 62, delivered: 23, optout: 4 }, rows: [] });
  });

  it("refuses bad dates", async () => {
    const { call } = await connect();
    for (const bad of [{ date_from: "2026-12-30" }, { date_from: "2026-02-30" }]) {
      expect((await call("get_message_report", { channel: "sms", ...DAY, ...bad })).isError).toBe(true);
    }
  });

  it("parses lists, empty results and failures", () => {
    expect(parseConsoleReport([{ a: 1, nested: {}, token: "t", user_id: 1 }])).toEqual({ totals: {}, rows: [{ a: 1 }] });
    expect(parseConsoleReport({ success: true, data: { total: "3", list: [{ a: "x" }] } })).toEqual({ totals: { total: 3 }, rows: [{ a: "x" }] });
    expect(parseConsoleReport({ success: false, message: "No data found" })).toEqual({ totals: {}, rows: [] });
    expect(() => parseConsoleReport({ success: false, message: "Invalid token" })).toThrow();
    expect(() => parseConsoleReport({ success: true })).toThrow();
  });

});

describe("LiveAuthkeyApi bulk and report requests", () => {
  const TOKEN = "CONSOLE_TOKEN_SECRET";
  function live(withConsole = true, response: () => Response = () => Response.json({ success: true, message: { total: 1 } })) {
    const { logger, lines } = captureLogger();
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const api = new LiveAuthkeyApi({
      apiKey: "API_KEY_SECRET",
      logger,
      timeoutMs: 5000,
      apiBaseUrl: "https://api.authkey.io",
      consoleBaseUrl: "https://console.authkey.io",
      webBaseUrl: "https://authkey.io",
      ...(withConsole ? { console: { userId: "42", token: TOKEN } } : {}),
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(input), init: init ?? {} });
        return response();
      }) as typeof fetch,
    });
    return { api, requests, lines };
  }
  const range = { dateFrom: "2026-12-01", dateTo: "2026-12-29" };
  const auth = { user_id: 42, token: TOKEN };

  it("sends the captured report payloads", async () => {
    const { api, requests, lines } = live();
    await api.getMessageReport({ channel: "whatsapp", ...range });
    await api.getMessageReport({ channel: "sms", ...range });
    await api.getMessageReport({ channel: "rcs", ...range });
    const summary = { ...auth, method: "summary", date_from: range.dateFrom, date_to: range.dateTo };
    const dates = { from_date: range.dateFrom, to_date: range.dateTo };
    expect(requests.map((r) => [r.url, JSON.parse(String(r.init.body))])).toEqual([
      ["https://console.authkey.io/api/whatsapp_report.php", summary],
      ["https://console.authkey.io/api/sms_report.php", summary],
      ["https://napi.authkey.io/api/v1/rcsCampReport", { ...auth, method: "campaign_report", ...dates }],
    ]);
    expect(lines.join("\n")).not.toContain(TOKEN);
  });

  it("sends the documented bulk WhatsApp request, without needing a console login", async () => {
    const { api, requests } = live(false, () => Response.json({ status: "Success", code: 200, LogID: "abc12345", Message: "Submitted Successfully" }));
    const recipients = [{ mobile: "9000000001", bodyValues: { "1": "Asha" } }, { mobile: "9000000002", bodyValues: {} }];
    expect(await api.sendBulkWhatsapp({ templateId: "501", countryCode: "91", recipients })).toMatchObject({ logId: "abc12345" });
    await api.sendBulkWhatsapp({ templateId: "501", countryCode: "91", recipients: recipients.slice(1), header: { url: "https://x.co/a.png" } });
    expect(requests[0]!.url).toBe("https://console.authkey.io/restapi/requestjson_v2.0.php");
    expect((requests[0]!.init.headers as Record<string, string>).Authorization).toBe("Basic API_KEY_SECRET");
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual({
      version: "2.0", country_code: "91", wid: "501", type: "text",
      data: [{ mobile: "9000000001", bodyValues: { "1": "Asha" } }, { mobile: "9000000002" }],
    });
    expect(JSON.parse(String(requests[1]!.init.body))).toMatchObject({
      type: "media", data: [{ mobile: "9000000002", headerValues: { headerData: "https://x.co/a.png" } }],
    });
  });

  it("sends the documented bulk SMS request and never logs the key", async () => {
    const { api, requests, lines } = live(false, () => Response.json({ status: "Success", code: 200, LogID: "abc12345", Message: "ok" }));
    const base = { senderId: "DEMOID", entityId: "11", dltTemplateId: "22", countryCode: "91" };
    await api.sendBulkSms({ ...base, messages: [{ mobile: "9000000001", text: "Hi" }, { mobile: "9000000002", text: "Yo" }] });
    await api.sendBulkSms({ ...base, messages: [{ mobile: "9000000001", text: "नमस्ते" }] });
    expect(requests[0]!.url).toBe("https://console.authkey.io/restapi/bulksms_json.php");
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual({
      version: "1.0", authkey: "API_KEY_SECRET", encrpt: "0", pe_id: "11", template_id: "22", country_code: "91", is_unicode: 0, sender: "DEMOID",
      messages: [{ dest: ["9000000001"], text: "Hi" }, { dest: ["9000000002"], text: "Yo" }],
    });
    expect(JSON.parse(String(requests[1]!.init.body))).toMatchObject({ is_unicode: 1 });
    expect(lines.join("\n")).not.toContain("API_KEY_SECRET");
  });

  it("explains a missing or rejected console login", async () => {
    const none = live(false);
    await expect(none.api.getMessageReport({ channel: "sms", ...range })).rejects.toThrow(/not set up/);
    expect(none.requests).toHaveLength(0);
    const refused = live(true, () => new Response("", { status: 401 }));
    await expect(refused.api.getMessageReport({ channel: "sms", ...range })).rejects.toThrow(/console token/);
  });

  it("gives the console login only to the API key it belongs to", () => {
    const env = testEnv({ AUTHKEY_API_KEY: "owner", AUTHKEY_CONSOLE_USER_ID: "42", AUTHKEY_CONSOLE_TOKEN: TOKEN });
    expect(consoleLoginFor(env, "owner")).toEqual({ userId: "42", token: TOKEN });
    expect(consoleLoginFor(env, "someone-else")).toBeUndefined();
    expect(() => testEnv({ AUTHKEY_API_KEY: "owner", AUTHKEY_CONSOLE_TOKEN: TOKEN })).toThrow(/AUTHKEY_CONSOLE_USER_ID/);
    expect(() => testEnv({ AUTHKEY_CONSOLE_USER_ID: "42", AUTHKEY_CONSOLE_TOKEN: TOKEN })).toThrow(/AUTHKEY_API_KEY/);
  });
});
