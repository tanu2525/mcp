import { afterEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "../src/mcp/server.js";
import { LiveAuthkeyApi } from "../src/services/authkey.live.js";
import { MockAuthkeyApi, type MockAuthkeyOptions } from "../src/services/authkey.mock.js";
import { parseFlashCallStatusResponse } from "../src/services/authkey.service.js";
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
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "channels-test", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  return { client, authkey, lines };
}

/** Calls that send something; template lookups are left out. */
const sends = (authkey: MockAuthkeyApi) => authkey.calls.filter((c) => c.method !== "listTemplates");

const textOf = (r: { content?: unknown }) =>
  ((r.content as Array<{ text?: string }> | undefined) ?? []).map((c) => c.text ?? "").join("\n");

describe("Phase 5 tools: discovery", () => {
  it("marks every send as destructive and the status lookup as read-only", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    for (const name of ["send_email", "send_voice", "send_flash_call", "send_rcs"]) {
      expect(tools.find((t) => t.name === name)?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
    expect(tools.find((t) => t.name === "get_flash_call_status")?.annotations).toMatchObject({ readOnlyHint: true });
  });
});

describe("send_email", () => {
  it("sends the template with username defaulting to the email's local part", async () => {
    const { client, authkey, lines } = await connect();
    const r = await client.callTool({
      name: "send_email",
      arguments: { email: "Asha.K@Example.com", template_id: "201", variables: { order_id: "ORD-VALUE-XYZ" } },
    });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ status: "submitted", channel: "email", recipient: "as***@example.com" });
    expect(sends(authkey)[0]).toEqual({
      method: "sendEmail",
      input: { email: "asha.k@example.com", templateId: "201", username: "asha.k", variables: { order_id: "ORD-VALUE-XYZ" } },
    });
    expect(lines.join("\n")).not.toContain("ORD-VALUE-XYZ");
  });

  it("uses name as username and refuses variables that would override request fields", async () => {
    const { client, authkey } = await connect();
    await client.callTool({
      name: "send_email",
      arguments: { email: "a@b.co", template_id: "201", name: "Asha", variables: { order_id: "1" } },
    });
    expect((sends(authkey)[0]?.input as { username: string }).username).toBe("Asha");
    for (const variables of [{ email: "x@y.z" }, { MID: "9" }, { username: "x" }]) {
      const r = await client.callTool({ name: "send_email", arguments: { email: "a@b.co", template_id: "201", variables } });
      expect(r.isError, JSON.stringify(variables)).toBe(true);
    }
    expect(await client.callTool({ name: "send_email", arguments: { email: "not-an-email", template_id: "201" } })).toMatchObject({
      isError: true,
    });
    expect(sends(authkey)).toHaveLength(1);
  });
});

describe("send_voice", () => {
  const base = { mobile: "9876543210", country_code: "91" };

  it("sends an approved voice template", async () => {
    const { client, authkey } = await connect();
    const r = await client.callTool({ name: "send_voice", arguments: { ...base, template_id: "302", variables: { name: "Asha" } } });
    expect(r.isError).toBeFalsy();
    expect(sends(authkey)[0]?.input).toEqual({ kind: "template", mobile: "9876543210", countryCode: "91", templateId: "302", variables: { name: "Asha" } });
  });

  it("sends text-to-speech", async () => {
    const { client, authkey } = await connect();
    await client.callTool({ name: "send_voice", arguments: { ...base, text: "Your order has shipped." } });
    expect(authkey.calls[0]?.input).toEqual({ kind: "tts", mobile: "9876543210", countryCode: "91", text: "Your order has shipped." });
  });

  it("needs exactly one of template_id or text", async () => {
    const { client, authkey } = await connect();
    for (const args of [base, { ...base, template_id: "1", text: "x" }, { ...base, text: "x", variables: { a: "1" } }]) {
      expect((await client.callTool({ name: "send_voice", arguments: args })).isError, JSON.stringify(args)).toBe(true);
    }
    expect(sends(authkey)).toEqual([]);
  });
});

describe("flash call", () => {
  it("sends a flash call and reads its status", async () => {
    const { client, authkey } = await connect();
    const sent = await client.callTool({ name: "send_flash_call", arguments: { mobile: "9876543210" } });
    const logId = (sent.structuredContent as { log_id: string }).log_id;
    const status = await client.callTool({ name: "get_flash_call_status", arguments: { log_id: logId } });
    expect(status.isError).toBeFalsy();
    expect(status.structuredContent).toEqual({ log_id: logId, status: "Submitted", recipient: "********3210" });
    expect(authkey.calls.map((c) => c.method)).toEqual(["sendFlashCall", "getFlashCallStatus"]);
  });

  it("parses the documented status response and reports unknown log IDs", () => {
    expect(
      parseFlashCallStatusResponse(
        { success: true, data: [{ logid: "a1b2c3d4e5", status: "Answered", callerid: "1800", call_start_time: "10:00", call_end_time: "" }] },
        "a1b2c3d4e5",
      ),
    ).toEqual({ logId: "a1b2c3d4e5", status: "Answered", callerId: "1800", callStartTime: "10:00" });
    for (const raw of [{ success: false, message: "Invalid logid" }, { success: true, data: [] }]) {
      try {
        parseFlashCallStatusResponse(raw, "x");
        expect.unreachable();
      } catch (e) {
        expect((e as AppError).code).toBe("NOT_FOUND");
      }
    }
    expect(() => parseFlashCallStatusResponse({ ok: 1 }, "x")).toThrow(AppError);
  });
});

describe("send_rcs", () => {
  const base = { mobile: "9876543210", country_code: "91", template_name: "promo_card", variables: { name: "Asha" } };

  it("looks up the sender from the template list when it is not given", async () => {
    const { client, authkey } = await connect();
    const r = await client.callTool({ name: "send_rcs", arguments: base });
    expect(r.isError).toBeFalsy();
    expect(authkey.calls.map((c) => c.method)).toEqual(["listTemplates", "sendRcs"]);
    expect(authkey.calls[1]?.input).toEqual({
      mobile: "9876543210",
      countryCode: "91",
      templateName: "promo_card",
      senderId: "69089f56a34077bfc4bb928e",
      variables: { name: "Asha" },
    });
  });

  it("checks a given sender against the template list", async () => {
    const { client, authkey } = await connect();
    const ok = await client.callTool({ name: "send_rcs", arguments: { ...base, sender_id: "69089f56a34077bfc4bb928e" } });
    expect(ok.isError).toBeFalsy();
    const wrong = await client.callTool({ name: "send_rcs", arguments: { ...base, sender_id: "BOT1" } });
    expect(textOf(wrong)).toMatch(/No RCS template with name "promo_card" for sender BOT1/);
    expect(sends(authkey).map((c) => c.method)).toEqual(["sendRcs"]);
  });

  it("refuses unknown templates and asks when several senders share a name", async () => {
    const unknown = await connect();
    const r1 = await unknown.client.callTool({ name: "send_rcs", arguments: { ...base, template_name: "nope" } });
    expect(textOf(r1)).toMatch(/No RCS template with name "nope"/);
    await close?.();

    const shared = await connect({
      templatesResponse: { rcs: { data: [{ temp_name: "promo_card", sender_id: "S1" }, { temp_name: "promo_card", sender_id: "S2" }] } },
    });
    const r2 = await shared.client.callTool({ name: "send_rcs", arguments: base });
    expect(textOf(r2)).toMatch(/several senders \(S1, S2\)/);
    expect(shared.authkey.calls.map((c) => c.method)).toEqual(["listTemplates"]);
  });
});

describe("LiveAuthkeyApi Phase 5 requests", () => {
  const KEY = "TESTKEY_p5_SECRET";

  function live() {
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
        // echo the key back to prove responses are scrubbed
        return new Response(JSON.stringify({ status: "Success", code: 200, LogID: "e".repeat(32), Message: `Submitted Successfully ${KEY}` }));
      }) as typeof fetch,
    });
    return { api, requests, lines };
  }
  const bodyOf = (r: { init: RequestInit }) => JSON.parse(String(r.init.body)) as Record<string, unknown>;
  const headersOf = (r: { init: RequestInit }) => (r.init.headers ?? {}) as Record<string, string>;

  it("sendEmail: POST authkey.io/restapi/requestjson.php with email, mid, username and top-level variables", async () => {
    const { api, requests } = live();
    const res = await api.sendEmail({ email: "a@b.co", templateId: "201", username: "Asha", variables: { order_id: "7" } });
    expect(res.message).not.toContain(KEY);
    expect(requests[0]!.url.href).toBe("https://authkey.io/restapi/requestjson.php");
    expect(headersOf(requests[0]!).Authorization).toBe(`Basic ${KEY}`);
    expect(bodyOf(requests[0]!)).toEqual({ order_id: "7", email: "a@b.co", mid: "201", username: "Asha" });
  });

  it("sendVoice: template via GET /request?vid, TTS via requestjson.php { voice }", async () => {
    const { api, requests } = live();
    await api.sendVoice({ kind: "template", mobile: "9876543210", countryCode: "91", templateId: "301", variables: { name: "A" } });
    await api.sendVoice({ kind: "tts", mobile: "9876543210", countryCode: "91", text: "Hello" });
    expect(requests[0]!.url.origin + requests[0]!.url.pathname).toBe("https://api.authkey.io/request");
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toEqual({ authkey: KEY, name: "A", mobile: "9876543210", country_code: "91", vid: "301" });
    expect(requests[1]!.url.href).toBe("https://authkey.io/restapi/requestjson.php");
    expect(bodyOf(requests[1]!)).toEqual({ country_code: "91", mobile: "9876543210", voice: "Hello" });
  });

  it("flash call: GET flashcall.php?mobile and flashcall_status.php?logid", async () => {
    const { api, requests } = live();
    await api.sendFlashCall({ mobile: "9876543210" });
    expect(requests[0]!.url.origin + requests[0]!.url.pathname).toBe("https://console.authkey.io/restapi/flashcall.php");
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toEqual({ authkey: KEY, mobile: "9876543210" });
    await api.getFlashCallStatus("abcd1234").catch(() => undefined);
    expect(requests[1]!.url.pathname).toBe("/restapi/flashcall_status.php");
    expect(requests[1]!.url.searchParams.get("logid")).toBe("abcd1234");
  });

  it("sendRcs: POST bulkrcs_json.php with the documented body, key in the body only, never logged", async () => {
    const { api, requests, lines } = live();
    await api.sendRcs({ mobile: "9876543210", countryCode: "91", templateName: "promo_card", senderId: "S1", variables: { var1: "A" } });
    const req = requests[0]!;
    expect(req.url.href).toBe("https://console.authkey.io/restapi/bulkrcs_json.php");
    expect(headersOf(req).Authorization).toBeUndefined();
    expect(bodyOf(req)).toEqual({
      version: "1.0",
      authkey: KEY,
      encrpt: "0",
      template_id: "promo_card",
      country_code: "91",
      is_unicode: 0,
      sender: "S1",
      messages: [{ dest: ["9876543210"], param: { var1: "A" } }],
    });
    expect(lines.join("\n")).not.toContain(KEY);
  });
});
