import { afterEach, describe, expect, it } from "vitest";
import { request as httpRequest } from "node:http";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { isMetadataDocumentUrl, isPrivateAddress, publicOnlyFetch } from "../src/auth/clients.js";
import { MemorySharedState } from "../src/auth/shared-state.js";
import { createMcpServer } from "../src/mcp/server.js";
import { runGuardedSend, type GuardedSend } from "../src/mcp/tools/send-guard.js";
import { startHttpServer, type RunningHttpServer } from "../src/mcp/transports/http.js";
import { MockAuthkeyApi } from "../src/services/authkey.mock.js";
import { captureLogger, testEnv } from "./helpers.js";

describe("SSRF address checks", () => {
  it("treats IPv4 embedded in IPv6 by its IPv4 address", () => {
    const privateForms = [
      "::ffff:7f00:1", // ::ffff:127.0.0.1 as URL() writes it
      "[::ffff:a9fe:a9fe]", // cloud metadata 169.254.169.254
      "::ffff:127.0.0.1",
      "64:ff9b::a9fe:a9fe", // NAT64
      "2002:7f00:1::", // 6to4
      "::127.0.0.1", // IPv4-compatible
      "::1",
      "::",
      "fe80::1%eth0",
      "fd12:3456::1",
      "ff02::1",
      "10.1.2.3",
      "100.64.0.1",
      "not-an-ip",
    ];
    for (const a of privateForms) expect(isPrivateAddress(a), a).toBe(true);
    for (const a of ["93.184.216.34", "2606:4700::6810:84e5", "::ffff:5db8:d822", "64:ff9b::5db8:d822"]) {
      expect(isPrivateAddress(a), a).toBe(false);
    }
  });

  it("accepts client ID documents on the default https port only", () => {
    expect(isMetadataDocumentUrl("https://chatgpt.com/oauth/client.json")).toBe(true);
    expect(isMetadataDocumentUrl("https://app.example:8443/client.json")).toBe(false);
    expect(isMetadataDocumentUrl("https://app.example:443/client.json")).toBe(true); // URL() drops :443
  });

  it("checks the DNS answer at connect time", async () => {
    // localhost resolves to a loopback address, so the connection is refused before any request is sent.
    await expect(publicOnlyFetch(new URL("https://localhost/client.json"), { signal: AbortSignal.timeout(5000) })).rejects.toThrow(
      /private address/,
    );
  });
});

describe("shared state", () => {
  it("reserves atomically, reports the holder, and expires", async () => {
    const s = new MemorySharedState();
    expect(await s.reserve("k", 1000, { now: 0 })).toBeUndefined();
    await s.annotate("k", "LOG1");
    expect(await s.reserve("k", 1000, { now: 10 })).toEqual({ at: 0, logId: "LOG1" });
    expect(await s.reserve("k", 1000, { now: 10, force: true })).toBeUndefined();
    expect(await s.reserve("k", 1000, { now: 2000 })).toBeUndefined(); // expired
    await s.release("k");
    expect(await s.reserve("k", 1000, { now: 2001 })).toBeUndefined();
  });
});

describe("send guard", () => {
  const send = (over: Partial<GuardedSend> = {}): GuardedSend => ({
    tool: "send_sms",
    channel: "sms",
    recipient: "91******10",
    confirmDuplicate: false,
    fingerprintPayload: { mobile: "9876543210", sid: "1002" },
    send: async () => ({ message: "Submitted Successfully", logId: "LOG" }),
    ...over,
  });

  it("blocks a duplicate across server instances sharing the state, per customer", async () => {
    const { logger } = captureLogger();
    const state = new MemorySharedState();
    // Two instances: different Authkey client objects, same shared state and customer.
    const a = { authkey: new MockAuthkeyApi(), logger, state, account: { customerId: "c1" } };
    const b = { authkey: new MockAuthkeyApi(), logger, state, account: { customerId: "c1" } };
    expect((await runGuardedSend(a, send())).isError).toBeFalsy();
    const dup = await runGuardedSend(b, send());
    expect(dup.isError).toBe(true);
    expect(JSON.stringify(dup.content)).toContain("log_id LOG");
    // Another customer sending the same content is not affected.
    expect((await runGuardedSend({ ...b, account: { customerId: "c2" } }, send())).isError).toBeFalsy();
  });

  it("enforces per-minute send limits without calling Authkey", async () => {
    const { logger, lines } = captureLogger();
    const deps = { authkey: new MockAuthkeyApi(), logger, sendLimits: { perMinute: 2, perDay: 100 } };
    let sent = 0;
    const one = (n: number) => runGuardedSend(deps, send({ fingerprintPayload: { n }, send: async () => (sent++, { message: "ok" }) }));
    expect((await one(1)).isError).toBeFalsy();
    expect((await one(2)).isError).toBeFalsy();
    const third = await one(3);
    expect(third.isError).toBe(true);
    expect(JSON.stringify(third.content)).toContain("limit of 2 messages per minute");
    expect(sent).toBe(2);
    expect(lines.join("\n")).toContain("send_limit_reached");
    // The refused send was released, so it is not reported as a duplicate later.
    expect(JSON.stringify((await one(3)).content)).not.toContain("already submitted");
  });

  it("applies the limit to send_otp too", async () => {
    const { logger } = captureLogger();
    const authkey = new MockAuthkeyApi();
    const server = createMcpServer({ logger, authkey, transport: "stdio", sendLimits: { perMinute: 1, perDay: 100 } });
    const client = new Client({ name: "t", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    const otp = () =>
      client.callTool({ name: "send_otp", arguments: { channel: "sms", template_id: "1001", mobile: "9876543210", country_code: "91" } });
    expect((await otp()).isError).toBeFalsy();
    const second = await otp();
    expect(second.isError).toBe(true);
    expect(JSON.stringify(second.content)).toContain("limit of 1 messages per minute");
    expect(authkey.calls.filter((c) => c.method === "sendOtp")).toHaveLength(1);
    await client.close();
  });
});

describe("HTTP hardening", () => {
  let running: RunningHttpServer | undefined;
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  const raw = (url: string, headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const req = httpRequest(url, { method: "GET", headers }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end();
    });

  it("logs refused requests, sets security headers and limits requests per client", async () => {
    const { logger, lines } = captureLogger();
    running = await startHttpServer(testEnv({ PUBLIC_BASE_URL: "https://mcp.example.test", MCP_REQUESTS_PER_MINUTE: "2" }), {
      logger,
      authkey: new MockAuthkeyApi(),
    });
    const base = running.url.replace(/\/mcp$/, "");

    expect(await raw(`${base}/health`, { Host: "evil.example" })).toBe(403);
    await new Promise((r) => setTimeout(r, 20));
    const refused = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.msg === "http_request_refused");
    expect(refused).toMatchObject({ status: 403, path: "/health" });

    const health = await fetch(`${base}/health`);
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("strict-transport-security")).toContain("max-age=");
    expect(health.headers.get("cache-control")).toBe("no-store");

    const call = () =>
      fetch(running!.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(200);
    const limited = await call();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
  });
});
