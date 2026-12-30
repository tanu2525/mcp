import { afterEach, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ClientRegistry } from "../src/auth/clients.js";
import { CredentialCipher, sha256 } from "../src/auth/crypto.js";
import { MemoryAuthStore } from "../src/auth/store.js";
import { TokenService } from "../src/auth/token.service.js";
import { startHttpServer, type RunningHttpServer } from "../src/mcp/transports/http.js";
import { MockAuthkeyApi } from "../src/services/authkey.mock.js";
import { CustomerService } from "../src/services/customer.service.js";
import { captureLogger, testEnv } from "./helpers.js";

/**
 * End-to-end OAuth: discovery, registration, sign-in, code + PKCE, tokens, refresh
 * rotation, revocation, scopes, disconnect and customer isolation. Real HTTP, in-memory
 * store, mock Authkey accounts (nothing is sent).
 */

const ISSUER = "https://mcp.example.test";
const RESOURCE = `${ISSUER}/mcp`;
const REDIRECT = "https://client.example/callback";
const ENC_KEY = randomBytes(32).toString("base64");

/** Mock Authkey accounts, by API key. */
const ACCOUNTS: Record<string, { email: string; balance: number }> = {
  KEY_alice_0001: { email: "alice@example.com", balance: 111 },
  KEY_bob_000002: { email: "bob@example.com", balance: 222 },
  KEY_alice_rotated: { email: "alice@example.com", balance: 111 },
};

let server: RunningHttpServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function start(options: { fetch?: typeof fetch; lookup?: (h: string) => Promise<Array<{ address: string; family: number }>> } = {}) {
  const { logger, lines } = captureLogger();
  const store = new MemoryAuthStore();
  const created: MockAuthkeyApi[] = [];
  const customers = new CustomerService(
    store,
    new CredentialCipher(ENC_KEY),
    (apiKey) => {
      const account = ACCOUNTS[apiKey];
      const api = new MockAuthkeyApi({
        accountResponse: account
          ? { success: true, currency: "INR", balance: account.balance, email: account.email }
          : { success: false, message: "Invalid authkey" },
      });
      created.push(api);
      return api;
    },
    logger,
  );
  const clients = new ClientRegistry({
    store,
    logger,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    lookup: options.lookup ?? (async () => [{ address: "93.184.216.34", family: 4 }]),
  });
  const tokens = new TokenService(store, { accessSeconds: 3600, refreshSeconds: 86400 }, logger);
  server = await startHttpServer(testEnv({ PUBLIC_BASE_URL: ISSUER, AUTH_MODE: "oauth", CREDENTIALS_ENCRYPTION_KEY: ENC_KEY }), {
    logger,
    oauth: { store, clients, tokens, customers },
  });
  const base = server.url.replace(/\/mcp$/, "");
  return { base, store, lines, created };
}

function pkce() {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

async function register(base: string, body: Record<string, unknown> = {}) {
  const res = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "Test App", ...body }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

async function openAuthorize(base: string, clientId: string, params: Record<string, string> = {}) {
  const { verifier, challenge } = pkce();
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-123",
    resource: RESOURCE,
    ...params,
  });
  const res = await fetch(`${base}/authorize?${query}`, { redirect: "manual" });
  const html = await res.text();
  return {
    res,
    html,
    verifier,
    requestId: html.match(/name="request_id" value="([^"]+)"/)?.[1] ?? "",
    csrf: html.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "",
  };
}

async function submit(base: string, form: Record<string, string | string[]>) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(form)) for (const item of Array.isArray(v) ? v : [v]) body.append(k, item);
  return fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ISSUER },
    body,
  });
}

async function token(base: string, params: Record<string, string>, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(params),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

/** Full sign-in: returns tokens for the given account. */
async function connectAccount(base: string, apiKey: string, scopes = ["authkey:read", "authkey:send", "authkey:contacts"]) {
  const client = await register(base);
  const auth = await openAuthorize(base, client.body.client_id!);
  const res = await submit(base, {
    request_id: auth.requestId,
    csrf: auth.csrf,
    email: ACCOUNTS[apiKey]!.email,
    api_key: apiKey,
    scope: scopes,
    decision: "approve",
  });
  const location = new URL(res.headers.get("location")!);
  const t = await token(base, {
    grant_type: "authorization_code",
    code: location.searchParams.get("code")!,
    redirect_uri: REDIRECT,
    code_verifier: auth.verifier,
    client_id: client.body.client_id!,
    resource: RESOURCE,
  });
  return { clientId: client.body.client_id!, location, ...t.body };
}

async function mcpClient(base: string, accessToken: string) {
  const client = new Client({ name: "oauth-test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${accessToken}` } } }),
  );
  return client;
}

function rawCall(base: string, accessToken: string | undefined, name: string) {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
  });
}

describe("discovery", () => {
  it("serves authorization server and protected resource metadata", async () => {
    const { base } = await start();
    const as = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(as).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      registration_endpoint: `${ISSUER}/register`,
      revocation_endpoint: `${ISSUER}/revoke`,
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      scopes_supported: ["authkey:read", "authkey:send", "authkey:contacts"],
    });
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      expect(await (await fetch(base + path)).json()).toMatchObject({ resource: RESOURCE, authorization_servers: [ISSUER] });
    }
  });

  it("lets browser-based clients call the OAuth endpoints (CORS)", async () => {
    const { base } = await start();
    const pre = await fetch(`${base}/token`, { method: "OPTIONS", headers: { Origin: "http://localhost:6274", "Access-Control-Request-Method": "POST" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    const reg = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:6274" },
      body: JSON.stringify({ redirect_uris: [REDIRECT] }),
    });
    expect(reg.status).toBe(201);
    expect(reg.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("lets a browser client on an allowed origin read the /mcp challenge, and refuses other origins", async () => {
    const { base } = await start();
    const pre = await fetch(`${base}/mcp`, { method: "OPTIONS", headers: { Origin: "http://127.0.0.1:6274", "Access-Control-Request-Method": "POST" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:6274");
    const res = await fetch(`${base}/mcp`, { method: "POST", headers: { Origin: "http://127.0.0.1:6274", "Content-Type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
    const evil = await fetch(`${base}/mcp`, { method: "POST", headers: { Origin: "https://evil.example", "Content-Type": "application/json" }, body: "{}" });
    expect(evil.status).toBe(403);
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("answers /mcp without a token with 401 and a resource_metadata challenge", async () => {
    const { base } = await start();
    for (const auth of [undefined, "akm_at_forged"]) {
      const res = await rawCall(base, auth, "check_balance");
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp"`);
    }
  });
});

describe("sign-in and tokens", () => {
  it("connects an account end to end and serves tools with that account", async () => {
    const { base, lines } = await start();
    const t = await connectAccount(base, "KEY_alice_0001");
    expect(t.location.origin + t.location.pathname).toBe(REDIRECT);
    expect(t.location.searchParams.get("state")).toBe("st-123");
    expect(t.location.searchParams.get("iss")).toBe(ISSUER);
    expect(t).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "authkey:read authkey:send authkey:contacts" });

    const client = await mcpClient(base, t.access_token!);
    const tools = (await client.listTools()).tools.map((x) => x.name);
    expect(tools).toContain("disconnect_authkey");
    const balance = await client.callTool({ name: "check_balance", arguments: {} });
    expect(balance.structuredContent).toEqual({ balance: 111, currency: "INR" });
    await client.close();

    // Secrets never reach the logs.
    const log = lines.join("\n");
    for (const secret of ["KEY_alice_0001", t.access_token!, t.refresh_token!]) expect(log).not.toContain(secret);
  });

  it("keeps customers apart", async () => {
    const { base } = await start();
    const alice = await connectAccount(base, "KEY_alice_0001");
    const bob = await connectAccount(base, "KEY_bob_000002");
    const a = await mcpClient(base, alice.access_token!);
    const b = await mcpClient(base, bob.access_token!);
    expect((await a.callTool({ name: "check_balance", arguments: {} })).structuredContent).toMatchObject({ balance: 111 });
    expect((await b.callTool({ name: "check_balance", arguments: {} })).structuredContent).toMatchObject({ balance: 222 });
    await a.close();
    await b.close();
  });

  it("stores the Authkey key encrypted, bound to its account", async () => {
    const { base, store } = await start();
    await connectAccount(base, "KEY_alice_0001");
    const customer = await store.findCustomerByEmail("alice@example.com");
    expect(customer?.encryptedKey).toMatch(/^v1\./);
    expect(customer?.encryptedKey).not.toContain("KEY_alice");
    const cipher = new CredentialCipher(ENC_KEY);
    expect(cipher.decrypt(customer!.encryptedKey, "authkey-customer:alice@example.com")).toBe("KEY_alice_0001");
    expect(() => cipher.decrypt(customer!.encryptedKey, "authkey-customer:bob@example.com")).toThrow();
    expect(() => new CredentialCipher(randomBytes(32).toString("base64")).decrypt(customer!.encryptedKey, "authkey-customer:alice@example.com")).toThrow();
  });

  it("re-shows the form on wrong credentials and gives up after 5 failures", async () => {
    const { base } = await start();
    const client = await register(base);
    const auth = await openAuthorize(base, client.body.client_id!);
    const attempt = (email: string, apiKey: string) =>
      submit(base, { request_id: auth.requestId, csrf: auth.csrf, email, api_key: apiKey, scope: "authkey:read", decision: "approve" });

    const wrongEmail = await attempt("mallory@example.com", "KEY_alice_0001");
    expect(wrongEmail.status).toBe(400);
    expect(await wrongEmail.text()).toContain("This API key and email do not match an Authkey account.");
    for (let i = 0; i < 3; i++) await attempt("alice@example.com", "KEY_wrong_9999");
    const last = await attempt("alice@example.com", "KEY_wrong_9999");
    expect(last.status).toBe(302);
    const location = new URL(last.headers.get("location")!);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("iss")).toBe(ISSUER);
  });

  it("serves sign-in pages with headers that let the browser post the form back", async () => {
    const { base } = await start();
    const client = await register(base);
    const auth = await openAuthorize(base, client.body.client_id!);
    // "no-referrer" makes browsers send "Origin: null" on the form POST, which is rejected.
    expect(auth.res.headers.get("referrer-policy")).toBe("same-origin");
    expect(auth.res.headers.get("content-security-policy")).toContain("form-action 'self' https://client.example");
    const nullOrigin = await fetch(`${base}/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null" },
      body: new URLSearchParams({ request_id: auth.requestId, csrf: auth.csrf, decision: "deny" }),
    });
    expect(nullOrigin.status).toBe(403);
  });

  it("returns access_denied when the user cancels, and rejects a forged form", async () => {
    const { base } = await start();
    const client = await register(base);
    const auth = await openAuthorize(base, client.body.client_id!);
    const forged = await submit(base, { request_id: auth.requestId, csrf: "nope", decision: "approve" });
    expect(forged.status).toBe(400);
    const cancel = await submit(base, { request_id: auth.requestId, csrf: auth.csrf, decision: "deny" });
    const location = new URL(cancel.headers.get("location")!);
    expect(Object.fromEntries(location.searchParams)).toMatchObject({ error: "access_denied", state: "st-123", iss: ISSUER });
    const again = await submit(base, { request_id: auth.requestId, csrf: auth.csrf, decision: "approve" });
    expect(await again.text()).toContain("expired");
  });

  it("validates the authorization request", async () => {
    const { base } = await start();
    const client = await register(base);
    const id = client.body.client_id!;

    const unknown = await openAuthorize(base, "akm_client_nope");
    expect(unknown.res.status).toBe(400);
    const badRedirect = await openAuthorize(base, id, { redirect_uri: "https://evil.example/cb" });
    expect(badRedirect.res.status).toBe(400); // shown, never redirected to an unregistered URI

    const cases: Array<[Record<string, string>, string]> = [
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ resource: "https://other.example/mcp" }, "invalid_target"],
      [{ scope: "openid profile" }, "invalid_scope"],
    ];
    // Shown as a page, not redirected: anyone can register a client, so redirecting before the
    // user interacted would make this server an open redirector.
    for (const [params, error] of cases) {
      const r = await openAuthorize(base, id, params);
      expect(r.res.status, JSON.stringify(params)).toBe(400);
      expect(r.res.headers.get("location")).toBeNull();
      expect(r.html, JSON.stringify(params)).toContain(error);
    }
  });

  it("labels the app name as unverified and names the redirect host", async () => {
    const { base } = await start();
    const client = await register(base);
    const page = await openAuthorize(base, client.body.client_id!);
    expect(page.html).toContain("not verified");
    expect(page.html).toContain("client.example");
  });

  it("answers malformed Basic client credentials with 401, not 500", async () => {
    const { base } = await start();
    const res = await fetch(`${base}/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from("%E0%A4%A:secret").toString("base64")}`,
      },
      body: new URLSearchParams({ grant_type: "authorization_code", code: "x", code_verifier: "y", redirect_uri: REDIRECT }),
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_client");
  });

  it("checks PKCE, client and one-time use of codes", async () => {
    const { base } = await start();
    const client = await register(base);
    const id = client.body.client_id!;
    const signIn = async () => {
      const auth = await openAuthorize(base, id);
      const res = await submit(base, {
        request_id: auth.requestId,
        csrf: auth.csrf,
        email: "alice@example.com",
        api_key: "KEY_alice_0001",
        scope: "authkey:read",
        decision: "approve",
      });
      return { code: new URL(res.headers.get("location")!).searchParams.get("code")!, verifier: auth.verifier };
    };
    const exchange = (code: string, verifier: string, clientId = id) =>
      token(base, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT });

    const a = await signIn();
    expect((await exchange(a.code, pkce().verifier)).body.error).toBe("invalid_grant");

    const b = await signIn();
    const other = await register(base);
    expect((await exchange(b.code, b.verifier, other.body.client_id!)).body.error).toBe("invalid_grant");

    const c = await signIn();
    const first = await exchange(c.code, c.verifier);
    expect(first.status).toBe(200);
    const replay = await exchange(c.code, c.verifier);
    expect(replay.body.error).toBe("invalid_grant");
    // The replay revoked what the first exchange issued.
    expect((await rawCall(base, first.body.access_token, "check_balance")).status).toBe(401);
  });

  it("rotates refresh tokens and ends the grant when an old one is replayed", async () => {
    const { base } = await start();
    const t = await connectAccount(base, "KEY_alice_0001");
    const refresh = (rt: string) => token(base, { grant_type: "refresh_token", refresh_token: rt, client_id: t.clientId });

    const r1 = await refresh(t.refresh_token!);
    expect(r1.status).toBe(200);
    expect(r1.body.refresh_token).not.toBe(t.refresh_token);
    expect((await rawCall(base, r1.body.access_token, "check_balance")).status).not.toBe(401);

    const replay = await refresh(t.refresh_token!);
    expect(replay.body.error).toBe("invalid_grant");
    expect((await rawCall(base, r1.body.access_token, "check_balance")).status).toBe(401);
    expect((await refresh(r1.body.refresh_token!)).body.error).toBe("invalid_grant");
  });

  it("narrows but never widens scopes on refresh", async () => {
    const { base } = await start();
    const t = await connectAccount(base, "KEY_alice_0001", ["authkey:read"]);
    const widen = await token(base, { grant_type: "refresh_token", refresh_token: t.refresh_token!, client_id: t.clientId, scope: "authkey:read authkey:send" });
    expect(widen.body.error).toBe("invalid_scope");
  });

  it("revokes a grant through /revoke", async () => {
    const { base } = await start();
    const t = await connectAccount(base, "KEY_alice_0001");
    const res = await fetch(`${base}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: t.refresh_token!, client_id: t.clientId }),
    });
    expect(res.status).toBe(200);
    expect((await rawCall(base, t.access_token!, "check_balance")).status).toBe(401);
  });

  it("requires the secret of a confidential client", async () => {
    const { base } = await start();
    const client = await register(base, { token_endpoint_auth_method: "client_secret_basic" });
    expect(client.status).toBe(201);
    expect(client.body.client_secret).toMatch(/^akm_cs_/);
    const params = { grant_type: "refresh_token", refresh_token: "akm_rt_x" };
    expect((await token(base, { ...params, client_id: client.body.client_id! })).status).toBe(401);
    const basic = (secret: string) => ({ Authorization: `Basic ${Buffer.from(`${client.body.client_id}:${secret}`).toString("base64")}` });
    expect((await token(base, params, basic("wrong"))).status).toBe(401);
    // Correct secret: authenticated, so the error is about the (bogus) grant instead.
    expect((await token(base, params, basic(client.body.client_secret!))).body.error).toBe("invalid_grant");
  });

  it("refuses bad registrations", async () => {
    const { base } = await start();
    for (const body of [
      { redirect_uris: ["http://evil.example/cb"] },
      { redirect_uris: ["https://ok.example/cb#frag"] },
      { redirect_uris: [] },
      { grant_types: ["client_credentials"] },
    ]) {
      const r = await register(base, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect((await register(base, { redirect_uris: ["http://127.0.0.1:33418/callback"] })).status).toBe(201);
  });
});

describe("scopes", () => {
  it("answers a tool outside the granted scopes with 403 insufficient_scope", async () => {
    const { base, created } = await start();
    const t = await connectAccount(base, "KEY_alice_0001", ["authkey:read"]);
    expect(t.scope).toBe("authkey:read");

    const denied = await rawCall(base, t.access_token!, "send_sms");
    expect(denied.status).toBe(403);
    const challenge = denied.headers.get("www-authenticate")!;
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="authkey:send"');
    expect(challenge).toContain("resource_metadata=");
    expect((await rawCall(base, t.access_token!, "add_contact")).status).toBe(403);
    const sendOnly = await connectAccount(base, "KEY_alice_0001", ["authkey:send"]);
    const readRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${sendOnly.access_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "authkey://account/balance" } }),
    });
    expect(readRes.status).toBe(403);
    expect(readRes.headers.get("www-authenticate")).toContain('scope="authkey:read"');

    const client = await mcpClient(base, t.access_token!);
    expect((await client.callTool({ name: "check_balance", arguments: {} })).isError).toBeFalsy();
    await client.close();
    expect(created.flatMap((api) => api.calls.map((c) => c.method))).not.toContain("sendSms");
  });
});

describe("disconnect", () => {
  it("disconnect_authkey signs out only the calling app", async () => {
    const { base, store } = await start();
    const first = await connectAccount(base, "KEY_alice_0001");
    const second = await connectAccount(base, "KEY_alice_0001");
    const client = await mcpClient(base, first.access_token!);
    const r = await client.callTool({ name: "disconnect_authkey", arguments: { confirmed: true } });
    expect(r.structuredContent).toEqual({ status: "disconnected", disconnect_all_url: `${ISSUER}/disconnect` });
    await client.close();

    expect((await rawCall(base, first.access_token!, "check_balance")).status).toBe(401);
    const refresh = await token(base, { grant_type: "refresh_token", refresh_token: first.refresh_token!, client_id: first.clientId });
    expect(refresh.body.error).toBe("invalid_grant");
    // The other app and the stored key are untouched.
    expect((await rawCall(base, second.access_token!, "check_balance")).status).toBe(200);
    expect(await store.findCustomerByEmail("alice@example.com")).toBeDefined();
  });

  it("signing in with a different key for the same account signs earlier apps out", async () => {
    const { base, store } = await start();
    const first = await connectAccount(base, "KEY_alice_0001");
    const same = await connectAccount(base, "KEY_alice_0001");
    expect((await rawCall(base, first.access_token!, "check_balance")).status).toBe(200); // same key: no change
    const rotated = await connectAccount(base, "KEY_alice_rotated");
    for (const t of [first, same]) expect((await rawCall(base, t.access_token!, "check_balance")).status).toBe(401);
    expect((await rawCall(base, rotated.access_token!, "check_balance")).status).toBe(200);
    expect((await store.findCustomerByEmail("alice@example.com"))?.keyHash).toBe(sha256("KEY_alice_rotated"));
  });

  it("the disconnect page needs the account's own key", async () => {
    const { base, store } = await start();
    const t = await connectAccount(base, "KEY_alice_0001");
    const post = (form: Record<string, string>) =>
      fetch(`${base}/disconnect`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ISSUER },
        body: new URLSearchParams(form),
      });
    expect((await post({ email: "alice@example.com", api_key: "KEY_bob_000002" })).status).toBe(400);
    expect(await store.findCustomerByEmail("alice@example.com")).toBeDefined();
    const ok = await post({ email: "alice@example.com", api_key: "KEY_alice_0001" });
    expect(await ok.text()).toContain("disconnected");
    expect((await rawCall(base, t.access_token!, "check_balance")).status).toBe(401);
  });
});

describe("client ID metadata documents", () => {
  const CIMD = "https://app.example/oauth/client.json";
  const doc = (over: Record<string, unknown> = {}) =>
    (async () =>
      new Response(JSON.stringify({ client_id: CIMD, client_name: "Example AI", redirect_uris: [REDIRECT], ...over }), {
        headers: { "Content-Type": "application/json", "Cache-Control": "max-age=600" },
      })) as typeof fetch;

  it("uses a valid document as the client", async () => {
    const { base, store } = await start({ fetch: doc() });
    const auth = await openAuthorize(base, CIMD);
    expect(auth.res.status).toBe(200);
    expect(auth.html).toContain("Example AI");
    expect(auth.html).toContain("client.example");
    expect((await store.getClient(CIMD))?.source).toBe("cimd");
  });

  it("refuses mismatched, private or confidential documents", async () => {
    for (const [options, why] of [
      [{ fetch: doc({ client_id: "https://other.example/c.json" }) }, "does not match"],
      [{ fetch: doc({ token_endpoint_auth_method: "private_key_jwt" }) }, "none"],
      [{ fetch: doc({ redirect_uris: ["http://evil.example/cb"] }) }, "redirect_uris"],
      [{ fetch: doc(), lookup: async () => [{ address: "10.0.0.5", family: 4 }] }, "private address"],
      [{ fetch: doc(), lookup: async () => [{ address: "::1", family: 6 }] }, "private address"],
    ] as const) {
      const { base } = await start(options);
      const auth = await openAuthorize(base, CIMD);
      expect(auth.res.status, why).toBe(400);
      expect(auth.html, why).toContain(why);
      await server?.close();
      server = undefined;
    }
  });
});

describe("token service", () => {
  it("rejects expired and revoked access tokens", async () => {
    const { logger } = captureLogger();
    const store = new MemoryAuthStore();
    const service = new TokenService(store, { accessSeconds: 60, refreshSeconds: 3600 }, logger);
    const issued = await service.issue({ customerId: "c1", clientId: "x", scopes: ["authkey:read"], resource: RESOURCE });
    await expect(service.verifyAccessToken(issued.access_token)).resolves.toMatchObject({ clientId: "x", extra: { customerId: "c1" } });
    const record = (await store.getToken(sha256(issued.access_token)))!;
    await store.saveToken({ ...record, expiresAt: new Date(Date.now() - 1000) });
    await expect(service.verifyAccessToken(issued.access_token)).rejects.toThrow(/invalid, expired or revoked/);
  });
});
