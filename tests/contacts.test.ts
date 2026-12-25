import { afterEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "../src/mcp/server.js";
import { LiveAuthkeyApi } from "../src/services/authkey.live.js";
import { MockAuthkeyApi, type MockAuthkeyOptions } from "../src/services/authkey.mock.js";
import { parseContactResponse, type AddContactInput } from "../src/services/authkey.service.js";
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
  const client = new Client({ name: "contacts-test", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  return { client, authkey, lines };
}

const textOf = (r: { content?: unknown }) =>
  ((r.content as Array<{ text?: string }> | undefined) ?? []).map((c) => c.text ?? "").join("\n");

const ONE = {
  list_name: "Customers",
  mobile: "8882111719",
  country_code: "91",
  source: "Zoho",
  fields: { name: "Asha Verma", email: "asha@example.com", platform: "Shopify" },
};

describe("add_contact", () => {
  it("adds one contact with its extra columns, and logs no personal data", async () => {
    const { client, authkey, lines } = await connect();
    const r = await client.callTool({ name: "add_contact", arguments: ONE });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toEqual({
      status: "added",
      list_name: "Customers",
      source: "Zoho",
      recipient: "********1719",
      fields: ["name", "email", "platform"],
      message: "Contact added successfully",
    });
    expect(authkey.calls).toEqual([
      {
        method: "addContact",
        input: { listName: "Customers", source: "Zoho", mobile: "8882111719", countryCode: "91", fields: ONE.fields },
      },
    ]);
    const log = lines.join("\n");
    expect(log).toContain("contact_added");
    for (const secret of ["Asha", "asha@example.com", "8882111719"]) expect(log).not.toContain(secret);
  });

  it("defaults the source and refuses bad list names and reserved column names", async () => {
    const { client, authkey } = await connect();
    const ok = await client.callTool({ name: "add_contact", arguments: { list_name: "Leads", mobile: "8882111719", country_code: "91" } });
    expect(ok.structuredContent).toMatchObject({ source: "MCP", fields: [] });

    for (const bad of [
      { ...ONE, list_name: "test sharma" },
      { ...ONE, list_name: "test1" },
      { ...ONE, list_name: "test_list" },
      { ...ONE, mobile: "+91 8882" },
      { ...ONE, fields: { mobile: "1" } },
      { ...ONE, fields: { List_Name: "Other" } },
      { ...ONE, fields: { authkey: "x" } },
    ]) {
      const r = await client.callTool({ name: "add_contact", arguments: bad });
      expect(r.isError, JSON.stringify(bad).slice(0, 90)).toBe(true);
    }
    expect(authkey.calls).toHaveLength(1);
  });

  it("reports Authkey's refusal", async () => {
    const { client } = await connect({ contactResponse: { status: "error", message: "Invalid list name" } });
    const r = await client.callTool({ name: "add_contact", arguments: ONE });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe("Authkey did not add the contact: Invalid list name (code: UPSTREAM_ERROR)");
  });
});

describe("add_contacts", () => {
  const BULK = {
    list_name: "Customers",
    source: "Zoho",
    country_code: "91",
    confirmed: true,
    contacts: [
      { mobile: "9000000001", fields: { name: "A" } },
      { mobile: "9000000002", country_code: "1", fields: { name: "B" } },
      { mobile: "9000000003" },
    ],
  };

  it("needs confirmed: true, at most 100 contacts and no duplicate numbers", async () => {
    const { client, authkey } = await connect();
    const many = Array.from({ length: 101 }, (_, i) => ({ mobile: String(9000000000 + i) }));
    for (const bad of [
      { ...BULK, confirmed: false },
      { ...BULK, confirmed: undefined },
      { ...BULK, contacts: [] },
      { ...BULK, contacts: many },
      { ...BULK, contacts: [{ mobile: "9000000001" }, { mobile: "9000000001", country_code: "91" }] },
    ]) {
      expect((await client.callTool({ name: "add_contacts", arguments: bad })).isError).toBe(true);
    }
    expect(authkey.calls).toEqual([]);
  });

  it("adds every contact with its own or the default country code", async () => {
    const { client, authkey } = await connect();
    const r = await client.callTool({ name: "add_contacts", arguments: BULK });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ total: 3, added: 3, failed: 0, unknown: 0, skipped: 0 });
    const inputs = authkey.calls.map((c) => c.input as AddContactInput);
    expect(inputs.map((i) => `${i.countryCode}-${i.mobile}`).sort()).toEqual(["1-9000000002", "91-9000000001", "91-9000000003"]);
    expect(inputs.find((i) => i.mobile === "9000000003")?.fields).toEqual({});
  });

  it("reports partial failures per contact", async () => {
    const { client } = await connect({
      contactResponse: (input: AddContactInput) =>
        input.mobile.endsWith("2") ? { success: false, message: "Invalid number" } : input.mobile.endsWith("3") ? { ok: 1 } : { success: true },
    });
    const r = await client.callTool({ name: "add_contacts", arguments: BULK });
    expect(r.isError).toBeFalsy();
    const out = r.structuredContent as { added: number; failed: number; unknown: number; results: Array<{ index: number; status: string }> };
    expect(out).toMatchObject({ added: 1, failed: 1, unknown: 1 });
    expect(out.results.map((x) => x.status)).toEqual(["added", "failed", "unknown"]);
    expect(textOf(r)).toMatch(/1 of 3 contact\(s\) added, 1 failed, 1 unknown/);
  });

  it("stops when the key is refused, and is an error when nothing was added", async () => {
    const { client, authkey } = await connect({ failSendsWith: new AppError("UNAUTHORIZED", "Authkey rejected the API key.") });
    const contacts = Array.from({ length: 20 }, (_, i) => ({ mobile: String(9000000100 + i) }));
    const r = await client.callTool({ name: "add_contacts", arguments: { ...BULK, contacts } });
    expect(r.isError).toBe(true);
    const out = r.structuredContent as { failed: number; skipped: number };
    expect(out.failed + out.skipped).toBe(20);
    expect(out.skipped).toBeGreaterThan(0);
    expect(authkey.calls.length).toBeLessThan(20);
  });
});

describe("addlistdata.php", () => {
  it("parses success, failure and unknown responses", () => {
    expect(parseContactResponse({ status: "Success", message: "Contact added" })).toEqual({ message: "Contact added" });
    expect(parseContactResponse("Data inserted successfully")).toEqual({ message: "Data inserted successfully" });
    expect(parseContactResponse({ success: true })).toEqual({ message: "Contact added" });
    for (const [raw, code] of [
      [{ success: false, message: "List name invalid" }, /did not add the contact: List name invalid/],
      [{ status: "error" }, /did not add the contact\./],
      [{ foo: "bar" }, /MAY have been added/],
    ] as const) {
      try {
        parseContactResponse(raw);
        expect.unreachable();
      } catch (e) {
        expect((e as AppError).publicMessage).toMatch(code);
      }
    }
  });

  it("live: POSTs the documented body with the key in the body only, never logged", async () => {
    const KEY = "TESTKEY_contacts_SECRET";
    const { logger, lines } = captureLogger();
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const api = new LiveAuthkeyApi({
      apiKey: KEY,
      logger,
      timeoutMs: 5000,
      apiBaseUrl: "https://api.authkey.io",
      consoleBaseUrl: "https://console.authkey.io",
      webBaseUrl: "https://authkey.io",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(input), init: init ?? {} });
        return new Response(JSON.stringify({ status: "Success", message: `Contact added ${KEY}` }));
      }) as typeof fetch,
    });
    const res = await api.addContact({
      listName: "testsharma",
      source: "Zoho",
      mobile: "8882111719",
      countryCode: "91",
      fields: { name: "Asha" },
    });
    expect(res.message).not.toContain(KEY);
    expect(requests[0]!.url).toBe("https://console.authkey.io/restapi/addlistdata.php");
    expect((requests[0]!.init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual({
      name: "Asha",
      authkey: KEY,
      list_name: "testsharma",
      source: "Zoho",
      country_code: "91",
      mobile: "8882111719",
    });
    expect(lines.join("\n")).not.toContain(KEY);
    expect(lines.join("\n")).not.toContain("8882111719");
  });
});
