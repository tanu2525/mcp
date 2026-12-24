import { afterEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "../src/mcp/server.js";
import { LiveAuthkeyApi } from "../src/services/authkey.live.js";
import { MockAuthkeyApi, type MockAuthkeyOptions } from "../src/services/authkey.mock.js";
import { extractVariables, parseTemplatesResponse } from "../src/services/authkey.service.js";
import { AppError } from "../src/utils/errors.js";
import { captureLogger } from "./helpers.js";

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
  const client = new Client({ name: "templates-test", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  return { client, authkey };
}

type Out = { channel: string; total: number; returned: number; templates: Array<Record<string, unknown>> };
const out = (r: { structuredContent?: unknown }) => r.structuredContent as Out;

describe("parseTemplatesResponse", () => {
  it("finds the list at the top level or under data/templates/results, including one nested level", () => {
    const t = { wid: "1", temp_name: "a" };
    for (const raw of [[t], { data: [t] }, { templates: [t] }, { results: [t] }, { data: { templates: [t] } }, JSON.stringify({ data: [t] })]) {
      expect(parseTemplatesResponse(raw, "whatsapp").map((x) => x.id)).toEqual(["1"]);
    }
  });

  it("uses the channel id fields and skips entries without an id", () => {
    const res = parseTemplatesResponse(
      { data: [{ sid: "11", template_name: "x" }, { mid: 22, name: "y" }, { temp_body: "no id here" }, "junk", null] },
      "sms",
    );
    expect(res.map((t) => [t.id, t.name])).toEqual([["11", "x"], ["22", "y"]]);
  });

  it("returns an empty list when Authkey reports no templates", () => {
    expect(parseTemplatesResponse({ data: [] }, "sms")).toEqual([]);
    expect(parseTemplatesResponse({ data: {} }, "sms")).toEqual([]);
  });

  it("reports a failure payload or an unrecognised shape as UPSTREAM_ERROR", () => {
    for (const raw of [{ success: false, message: "Invalid authkey" }, { foo: 1 }, "not json", 42]) {
      expect(() => parseTemplatesResponse(raw, "whatsapp")).toThrow(AppError);
    }
    try {
      parseTemplatesResponse({ status: false, message: "Invalid authkey" }, "sms");
    } catch (e) {
      expect((e as AppError).publicMessage).toBe("Authkey could not list templates: Invalid authkey");
    }
  });

  it("RCS: id is the template name, one entry per name + sender", () => {
    const res = parseTemplatesResponse(
      {
        data: [
          { id: "1", temp_name: "card", sender_id: "S1", sender_name: "Bot" },
          { id: "2", temp_name: "card", sender_id: "S1" },
          { id: "3", temp_name: "card", sender_id: "S2" },
        ],
      },
      "rcs",
    );
    expect(res.map((t) => [t.id, t.senderId])).toEqual([["card", "S1"], ["card", "S2"]]);
    expect(res[0]?.senderName).toBe("Bot");
  });

  it("extracts {{n}} and {#var#} placeholders once each", () => {
    expect(extractVariables("Hi {{1}}, order {{2}}; again {{1}}. OTP {#2fa#} {# name #}")).toEqual([
      "{{1}}",
      "{{2}}",
      "{#2fa#}",
      "{#name#}",
    ]);
  });
});

describe("get_templates tool", () => {
  it("is discoverable and read-only", async () => {
    const { client } = await connect();
    const tool = (await client.listTools()).tools.find((t) => t.name === "get_templates");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tool?.inputSchema.required).toEqual(["channel"]);
  });

  it("lists the templates of the requested channel", async () => {
    const { client, authkey } = await connect();
    const r = await client.callTool({ name: "get_templates", arguments: { channel: "whatsapp" } });
    expect(r.isError).toBeFalsy();
    expect(out(r)).toMatchObject({ channel: "whatsapp", total: 2, returned: 2 });
    expect(out(r).templates[0]).toEqual({
      id: "101",
      name: "order_confirmation",
      body: "Hi {{1}}, your order {{2}} is confirmed.",
      variables: ["{{1}}", "{{2}}"],
      status: "approved",
      language: "en",
    });
    expect(authkey.calls).toEqual([{ method: "listTemplates", input: "whatsapp" }]);
  });

  it("returns RCS templates with their sender", async () => {
    const { client } = await connect();
    const r = await client.callTool({ name: "get_templates", arguments: { channel: "rcs" } });
    expect(out(r).templates).toEqual([
      expect.objectContaining({ id: "promo_card", sender_id: "69089f56a34077bfc4bb928e", sender_name: "Demo Bot" }),
    ]);
  });

  it("supports search, limit and include_body=false", async () => {
    const { client } = await connect();
    const s = await client.callTool({ name: "get_templates", arguments: { channel: "whatsapp", search: "OTP" } });
    expect(out(s).templates.map((t) => t.id)).toEqual(["102"]);

    const l = await client.callTool({ name: "get_templates", arguments: { channel: "whatsapp", limit: 1, include_body: false } });
    expect(out(l)).toMatchObject({ total: 2, returned: 1 });
    expect(out(l).templates[0]).not.toHaveProperty("body");
  });

  it("says so when there are no templates", async () => {
    const { client } = await connect({ templatesResponse: { email: { data: [] } } });
    const r = await client.callTool({ name: "get_templates", arguments: { channel: "email" } });
    expect(r.isError).toBeFalsy();
    expect(out(r)).toMatchObject({ total: 0, returned: 0, templates: [] });
  });

  it("rejects an unknown channel and out-of-range limit", async () => {
    const { client, authkey } = await connect();
    for (const args of [{ channel: "fax" }, {}, { channel: "sms", limit: 0 }, { channel: "sms", limit: 500 }]) {
      const r = await client.callTool({ name: "get_templates", arguments: args });
      expect(r.isError, JSON.stringify(args)).toBe(true);
    }
    expect(authkey.calls).toEqual([]);
  });

  it("returns a safe error when Authkey fails", async () => {
    const { client } = await connect({ failWith: new Error("socket hang up authkey=SECRET") });
    const r = await client.callTool({ name: "get_templates", arguments: { channel: "sms" } });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).not.toContain("SECRET");
  });
});

describe("LiveAuthkeyApi.listTemplates", () => {
  it("POSTs {channel} to console.authkey.io/restapi/getAllTemplate.php with the key in the Authorization header only", async () => {
    const KEY = "TESTKEY_tpl_SECRET";
    const { logger, lines } = captureLogger();
    const requests: Array<{ url: URL; init?: RequestInit }> = [];
    const api = new LiveAuthkeyApi({
      apiKey: KEY,
      logger,
      timeoutMs: 5000,
      apiBaseUrl: "https://api.authkey.io",
      consoleBaseUrl: "https://console.authkey.io",
      webBaseUrl: "https://authkey.io",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: new URL(String(input)), ...(init ? { init } : {}) });
        return new Response(JSON.stringify({ data: [{ wid: "7", temp_name: "hello", note: KEY }] }), { status: 200 });
      }) as typeof fetch,
    });

    const templates = await api.listTemplates("whatsapp");
    expect(templates.map((t) => t.id)).toEqual(["7"]);

    const req = requests[0]!;
    expect(req.url.href).toBe("https://console.authkey.io/restapi/getAllTemplate.php");
    expect(req.init?.method).toBe("POST");
    expect(JSON.parse(String(req.init?.body))).toEqual({ channel: "whatsapp" });
    expect((req.init?.headers as Record<string, string>).Authorization).toBe(`Basic ${KEY}`);
    expect(lines.join("\n")).not.toContain(KEY);
  });
});
