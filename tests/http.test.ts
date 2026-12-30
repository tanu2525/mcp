import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { request as httpRequest } from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startHttpServer, type RunningHttpServer } from "../src/mcp/transports/http.js";
import { MockAuthkeyApi } from "../src/services/authkey.mock.js";
import { captureLogger, testEnv } from "./helpers.js";

/** Raw request so we can set a forged Host header (fetch forbids it). */
function rawGet(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: "GET", headers }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("Streamable HTTP server", () => {
  let running: RunningHttpServer;
  let base: string;
  const { logger, lines } = captureLogger();

  beforeAll(async () => {
    running = await startHttpServer(testEnv({ PUBLIC_BASE_URL: "https://mcp.example.test" }), {
      logger,
      authkey: new MockAuthkeyApi(),
    });
    base = running.url.replace(/\/mcp$/, "");
  });

  afterAll(async () => {
    await running.close();
  });

  it("serves a health check", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", server: "authkey-mcp", version: "1.0.0" });
  });

  it("returns JSON 404 for unknown routes", async () => {
    const res = await fetch(`${base}/nope`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("accepts the configured public host", async () => {
    const res = await rawGet(`${base}/health`, { Host: "mcp.example.test" });
    expect(res.status).toBe(200);
  });

  it("rejects unknown Host headers (DNS-rebinding protection)", async () => {
    const res = await rawGet(`${base}/health`, { Host: "attacker.example" });
    expect(res.status).toBe(403);
  });

  it("rejects disallowed browser origins", async () => {
    const res = await fetch(`${base}/health`, { headers: { Origin: "https://attacker.example" } });
    expect(res.status).toBe(403);
  });

  it("lists and calls tools over Streamable HTTP", async () => {
    const client = new Client({ name: "http-test-client", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(running.url)));
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "add_contact",
        "add_contacts",
        "check_balance",
        "create_sms_campaign",
        "create_whatsapp_campaign",
        "get_account_info",
        "get_flash_call_status",
        "get_message_report",
        "get_server_status",
        "get_template",
        "get_templates",
        "send_email",
        "send_flash_call",
        "send_otp",
        "send_rcs",
        "send_sms",
        "send_voice",
        "send_whatsapp",
        "send_whatsapp_template",
        "validate_authkey_credentials",
        "verify_otp",
      ]);

      const balance = await client.callTool({ name: "check_balance", arguments: {} });
      expect(balance.structuredContent).toEqual({ balance: 180.426684, currency: "INR" });

      const result = await client.callTool({ name: "get_server_status", arguments: {} });
      expect(result.structuredContent).toMatchObject({ status: "ok", transport: "http" });
    } finally {
      await client.close();
    }
  });

  it("writes structured access logs without headers", () => {
    const entries = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    const access = entries.filter((e) => e.msg === "http_request");
    expect(access.length).toBeGreaterThan(0);
    for (const entry of access) {
      expect(entry).toHaveProperty("status");
      expect(entry).not.toHaveProperty("headers");
    }
  });
});
