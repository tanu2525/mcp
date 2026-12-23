import { describe, expect, it } from "vitest";
import { LiveAuthkeyApi } from "../src/services/authkey.live.js";
import { AppError } from "../src/utils/errors.js";
import { captureLogger } from "./helpers.js";

const KEY = "TESTKEY_abc123SECRET";

interface Captured {
  url: URL;
  init: RequestInit | undefined;
}

/** Live client wired to a fake fetch: nothing leaves the process. */
function client(respond: (url: URL) => Response | Promise<Response>) {
  const { logger, lines } = captureLogger();
  const requests: Captured[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ url, init });
    return respond(url);
  }) as typeof fetch;
  const api = new LiveAuthkeyApi({
    apiKey: KEY,
    logger,
    timeoutMs: 5000,
    apiBaseUrl: "https://api.authkey.io",
    consoleBaseUrl: "https://console.authkey.io",
    webBaseUrl: "https://authkey.io",
    fetch: fakeFetch,
  });
  return { api, requests, lines };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function expectAppError(promise: Promise<unknown>, code: string, message?: RegExp) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppError);
  expect((error as AppError).code).toBe(code);
  if (message) expect((error as AppError).publicMessage).toMatch(message);
}

describe("LiveAuthkeyApi request building (per Authkey Postman docs)", () => {
  it("sendOtp sms -> GET api.authkey.io/request with authkey, mobile, country_code, sid", async () => {
    const { api, requests } = client(() => json({ LogID: "a".repeat(32), Message: "Submitted Successfully" }));
    const res = await api.sendOtp({ channel: "sms", templateId: "1001", mobile: "9876543210", countryCode: "91" });
    expect(res).toEqual({ logId: "a".repeat(32), message: "Submitted Successfully" });
    const { url, init } = requests[0]!;
    expect(init?.method).toBe("GET");
    expect(`${url.origin}${url.pathname}`).toBe("https://api.authkey.io/request");
    expect(Object.fromEntries(url.searchParams)).toEqual({ authkey: KEY, mobile: "9876543210", country_code: "91", sid: "1001" });
  });

  it.each([
    ["whatsapp", "wid"],
    ["voice", "vid"],
  ] as const)("sendOtp %s uses the %s template parameter", async (channel, param) => {
    const { api, requests } = client(() => json({ LogID: "b".repeat(32), Message: "Submitted Successfully" }));
    await api.sendOtp({ channel, templateId: "77", mobile: "9876543210", countryCode: "91" });
    expect(requests[0]!.url.searchParams.get(param)).toBe("77");
    expect(requests[0]!.url.searchParams.has("sid")).toBe(false);
  });

  it("sendOtp email sends email + mid and no mobile fields", async () => {
    const { api, requests } = client(() => json({ LogID: "c".repeat(32), Message: "Submitted Successfully" }));
    await api.sendOtp({ channel: "email", templateId: "9", email: "a@b.co" });
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toEqual({ authkey: KEY, email: "a@b.co", mid: "9" });
  });

  it("verifyOtp -> GET console.authkey.io/api/2fa_verify.php with channel, otp, logid", async () => {
    const { api, requests } = client(() => json({ status: true, message: "Valid OTP" }));
    expect(await api.verifyOtp({ channel: "sms", otp: "1234", logId: "d".repeat(32) })).toEqual({ valid: true, message: "Valid OTP" });
    const { url } = requests[0]!;
    expect(`${url.origin}${url.pathname}`).toBe("https://console.authkey.io/api/2fa_verify.php");
    expect(Object.fromEntries(url.searchParams)).toEqual({ authkey: KEY, channel: "sms", otp: "1234", logid: "d".repeat(32) });
  });

  it("verifyOtp reports an expired OTP as valid=false", async () => {
    const { api } = client(() => json({ status: false, message: "OTP expired." }));
    expect(await api.verifyOtp({ channel: "sms", otp: "1234", logId: "e".repeat(32) })).toEqual({ valid: false, message: "OTP expired." });
  });

  it("getAccount -> POST authkey.io/restapi/getbalance.php?authkey=", async () => {
    const { api, requests } = client(() => json({ success: true, currency: "INR", balance: 10, email: "x@y.zz" }));
    expect(await api.getAccount()).toEqual({ balance: 10, currency: "INR", email: "x@y.zz" });
    expect(requests[0]!.init?.method).toBe("POST");
    expect(`${requests[0]!.url.origin}${requests[0]!.url.pathname}`).toBe("https://authkey.io/restapi/getbalance.php");
  });
});

describe("LiveAuthkeyApi error handling and secrecy", () => {
  it("maps HTTP 401 to UNAUTHORIZED", async () => {
    const { api } = client(() => new Response("Unauthorized", { status: 401 }));
    await expectAppError(api.getAccount(), "UNAUTHORIZED", /API key/);
  });

  it("maps HTTP 500 to UPSTREAM_ERROR", async () => {
    const { api } = client(() => new Response("oops", { status: 500 }));
    await expectAppError(api.getAccount(), "UPSTREAM_ERROR", /HTTP 500/);
  });

  it("maps non-JSON bodies to UPSTREAM_ERROR", async () => {
    const { api } = client(() => new Response("<html>maintenance</html>", { status: 200 }));
    await expectAppError(api.getAccount(), "UPSTREAM_ERROR", /non-JSON/);
  });

  it("maps timeouts to UPSTREAM_TIMEOUT", async () => {
    const { api } = client(() => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    await expectAppError(api.getAccount(), "UPSTREAM_TIMEOUT");
  });

  it("maps network failures to UPSTREAM_ERROR", async () => {
    const { api } = client(() => {
      throw new TypeError(`fetch failed for https://api.authkey.io/request?authkey=${KEY}`);
    });
    await expectAppError(api.getAccount(), "UPSTREAM_ERROR", /Could not reach/);
  });

  it("surfaces Authkey's message when a send is rejected, with the key scrubbed", async () => {
    const { api } = client(() => json({ Message: `Invalid authkey ${KEY}` }));
    await expectAppError(
      api.sendOtp({ channel: "sms", templateId: "1", mobile: "9876543210", countryCode: "91" }),
      "UPSTREAM_ERROR",
      /^Authkey did not accept the request: Invalid authkey \[REDACTED\]$/,
    );
  });

  it("never writes the API key or query string to logs", async () => {
    const { api, lines } = client((url) =>
      url.pathname === "/request" ? json({ LogID: "f".repeat(32), Message: "ok" }) : new Response("x", { status: 500 }),
    );
    await api.sendOtp({ channel: "sms", templateId: "1", mobile: "9876543210", countryCode: "91" });
    await api.getAccount().catch(() => undefined);
    const throwing = client(() => {
      throw new TypeError(`connect failed ?authkey=${KEY}`);
    });
    await throwing.api.getAccount().catch(() => undefined);
    const all = [...lines, ...throwing.lines].join("\n");
    expect(all).toContain("authkey_request");
    expect(all).not.toContain(KEY);
    expect(all).not.toContain("9876543210");
  });
});
