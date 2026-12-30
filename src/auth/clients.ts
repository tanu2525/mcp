import { lookup as dnsLookupCallback, type LookupAddress, type LookupOptions } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { isIP } from "node:net";
import * as z from "zod/v4";
import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import { newId, newSecret, sha256 } from "./crypto.js";
import type { AuthStore, ClientRecord, TokenEndpointAuthMethod } from "./store.js";
import type { Logger } from "../utils/logger.js";

/**
 * OAuth client identification, as the MCP authorization spec (2026-07-28) orders it:
 *
 * 1. Client ID Metadata Documents (CIMD): the client_id is an https URL whose JSON document
 *    lists the client's name and redirect URIs. Fetched here with SSRF protection, cached.
 *    ChatGPT prefers this.
 * 2. Dynamic Client Registration (RFC 7591, deprecated by the spec but still used by
 *    clients): POST /register stores the client.
 *
 * Redirect URIs must be https, or http on a loopback address for desktop apps, and are
 * matched exactly at authorization time.
 */

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isAllowedRedirectUri(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

export function isLoopbackRedirect(value: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(value).hostname);
  } catch {
    return false;
  }
}

const RedirectUris = z
  .array(z.string().max(2000).refine(isAllowedRedirectUri, "Redirect URIs must be https, or http on localhost, with no fragment"))
  .min(1)
  .max(10);

const RegistrationRequest = z.object({
  redirect_uris: RedirectUris,
  client_name: z.string().trim().min(1).max(100).optional(),
  client_uri: z.url({ protocol: /^https$/ }).max(2000).optional(),
  token_endpoint_auth_method: z.enum(["none", "client_secret_post", "client_secret_basic"]).default("none"),
  grant_types: z
    .array(z.string())
    .default(["authorization_code", "refresh_token"])
    .refine((g) => g.includes("authorization_code") && g.every((x) => x === "authorization_code" || x === "refresh_token"), {
      message: "Only authorization_code and refresh_token grants are supported",
    }),
  response_types: z
    .array(z.string())
    .default(["code"])
    .refine((r) => r.length === 1 && r[0] === "code", { message: "Only the code response type is supported" }),
});

const MetadataDocument = z.object({
  client_id: z.string(),
  client_name: z.string().trim().min(1).max(200),
  redirect_uris: RedirectUris,
  client_uri: z.string().optional(),
  token_endpoint_auth_method: z.string().default("none"),
});

export interface ClientRegistryOptions {
  store: AuthStore;
  logger: Logger;
  /** Injected in tests. Default: publicOnlyFetch (DNS answer checked at connect time). */
  fetch?: (url: URL, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;
  lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

export class ClientRegistry {
  private readonly fetchFn: NonNullable<ClientRegistryOptions["fetch"]>;
  private readonly lookup: (hostname: string) => Promise<Array<{ address: string; family: number }>>;

  constructor(private readonly options: ClientRegistryOptions) {
    this.fetchFn = options.fetch ?? publicOnlyFetch;
    this.lookup = options.lookup ?? ((h) => dnsLookup(h, { all: true, verbatim: true }));
  }

  /** RFC 7591 registration. Returns the response body. */
  async register(body: unknown): Promise<Record<string, unknown>> {
    const parsed = RegistrationRequest.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const invalidRedirect = issue?.path[0] === "redirect_uris";
      throw new OAuthError(
        invalidRedirect ? OAuthErrorCode.InvalidRedirectUri : OAuthErrorCode.InvalidClientMetadata,
        `${issue?.path.join(".") || "request"}: ${issue?.message ?? "invalid"}`,
      );
    }
    const req = parsed.data;
    const clientId = `akm_client_${newId()}`;
    const method: TokenEndpointAuthMethod = req.token_endpoint_auth_method;
    const secret = method === "none" ? undefined : newSecret("akm_cs_");
    const record: ClientRecord = {
      clientId,
      clientName: req.client_name ?? "Unnamed MCP client",
      redirectUris: req.redirect_uris,
      tokenEndpointAuthMethod: method,
      source: "dcr",
      createdAt: new Date(),
      ...(secret ? { clientSecretHash: sha256(secret) } : {}),
      ...(req.client_uri ? { clientUri: req.client_uri } : {}),
    };
    await this.options.store.saveClient(record);
    this.options.logger.info("oauth_client_registered", { clientId, clientName: record.clientName, method });
    return {
      client_id: clientId,
      client_id_issued_at: Math.floor(record.createdAt.getTime() / 1000),
      client_name: record.clientName,
      redirect_uris: record.redirectUris,
      token_endpoint_auth_method: method,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    };
  }

  /** Finds a client by ID: a registered client, or a CIMD URL (fetched and cached). */
  async resolve(clientId: string): Promise<ClientRecord | undefined> {
    const known = await this.options.store.getClient(clientId);
    if (known) return known;
    if (!isMetadataDocumentUrl(clientId)) return undefined;
    return this.fetchMetadataDocument(clientId);
  }

  private async fetchMetadataDocument(clientId: string): Promise<ClientRecord> {
    const fail = (why: string) => {
      this.options.logger.warn("cimd_rejected", { clientId, reason: why });
      return new OAuthError(OAuthErrorCode.InvalidClient, `The client ID metadata document could not be used: ${why}`);
    };
    const url = new URL(clientId);
    await this.assertPublicHost(url.hostname).catch((e: Error) => {
      throw fail(e.message);
    });

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw fail("fetch failed");
    }
    if (!response.ok) throw fail(`HTTP ${response.status}`);
    const text = await readLimited(response, 16 * 1024).catch(() => undefined);
    if (text === undefined) throw fail("document too large");

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw fail("not JSON");
    }
    const doc = MetadataDocument.safeParse(json);
    if (!doc.success) throw fail(`${doc.error.issues[0]?.path.join(".") ?? "document"} is missing or invalid`);
    if (doc.data.client_id !== clientId) throw fail("client_id in the document does not match its URL");
    if (doc.data.token_endpoint_auth_method !== "none") throw fail("only token_endpoint_auth_method \"none\" is supported");

    const record: ClientRecord = {
      clientId,
      clientName: doc.data.client_name,
      redirectUris: doc.data.redirect_uris,
      tokenEndpointAuthMethod: "none",
      source: "cimd",
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + cacheSeconds(response.headers.get("cache-control")) * 1000),
    };
    await this.options.store.saveClient(record);
    this.options.logger.info("cimd_client_loaded", { clientId, clientName: record.clientName });
    return record;
  }

  /** SSRF guard: the metadata host must resolve only to public addresses. */
  private async assertPublicHost(hostname: string): Promise<void> {
    const host = hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await this.lookup(host);
    if (!addresses.length) throw new Error("host does not resolve");
    for (const { address } of addresses) {
      if (isPrivateAddress(address)) throw new Error("host resolves to a private address");
    }
  }
}

/** CIMD client IDs are https URLs with a path, no query or fragment. */
export function isMetadataDocumentUrl(value: string): boolean {
  try {
    const url = new URL(value);
    // Default port only: a client ID cannot be used to reach other services on a host.
    return (
      url.protocol === "https:" && !url.port && url.pathname.length > 1 && !url.search && !url.hash && !url.username && !url.password
    );
  } catch {
    return false;
  }
}

/**
 * True for any address that is not plain public unicast: loopback, private, link-local
 * (incl. cloud metadata 169.254.169.254), CGNAT, multicast, reserved, and IPv6 forms
 * that embed an IPv4 address (mapped ::ffff:a.b.c.d in either notation, compatible
 * ::a.b.c.d, NAT64 64:ff9b::/96, 6to4 2002::/16), which are judged by that IPv4 address.
 * Anything that does not parse counts as private.
 */
export function isPrivateAddress(address: string): boolean {
  const a = address.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (isIP(a) === 4) return isPrivateIPv4(a.split(".").map(Number));
  if (isIP(a) !== 6) return true;
  const w = ipv6Words(a);
  if (!w) return true;
  const v4At = (i: number) => [w[i]! >> 8, w[i]! & 255, w[i + 1]! >> 8, w[i + 1]! & 255];
  const zeros = (from: number, to: number) => w.slice(from, to).every((x) => x === 0);
  if (zeros(0, 5) && w[5] === 0xffff) return isPrivateIPv4(v4At(6)); // ::ffff:a.b.c.d
  if (zeros(0, 6)) return true; // ::, ::1 and IPv4-compatible ::a.b.c.d (deprecated)
  if (w[0] === 0x64 && w[1] === 0xff9b && zeros(2, 6)) return isPrivateIPv4(v4At(6)); // NAT64
  if (w[0] === 0x2002) return isPrivateIPv4(v4At(1)); // 6to4
  const first = w[0]!;
  return (
    (first & 0xfe00) === 0xfc00 || // fc00::/7 unique local
    (first & 0xffc0) === 0xfe80 || // fe80::/10 link-local
    (first & 0xffc0) === 0xfec0 || // fec0::/10 site-local (deprecated)
    (first & 0xff00) === 0xff00 || // multicast
    (first === 0x2001 && w[1]! < 0x200) || // 2001::/23 IETF special purpose (Teredo, ORCHID…)
    (first === 0x2001 && w[1] === 0x0db8) || // documentation
    first === 0x0100 // 100::/64 discard
  );
}

function isPrivateIPv4([x, y]: number[]): boolean {
  if (x === undefined || y === undefined) return true;
  return (
    x === 0 ||
    x === 10 ||
    x === 127 ||
    (x === 100 && y >= 64 && y <= 127) ||
    (x === 169 && y === 254) ||
    (x === 172 && y >= 16 && y <= 31) ||
    (x === 192 && y === 168) ||
    (x === 192 && y === 0) ||
    (x === 198 && (y === 18 || y === 19)) ||
    x >= 224
  );
}

/** Expands an IPv6 address (already checked with isIP) into its eight 16-bit words. */
function ipv6Words(address: string): number[] | undefined {
  let text = address;
  const dotted = text.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [b0, b1, b2, b3] = dotted.slice(2).map(Number) as [number, number, number, number];
    text = `${dotted[1]}${((b0 << 8) | b1).toString(16)}:${((b2 << 8) | b3).toString(16)}`;
  }
  const [head, tail, extra] = text.split("::");
  if (extra !== undefined) return undefined;
  const parse = (part: string | undefined) => (part ? part.split(":").map((h) => parseInt(h, 16)) : []);
  const left = parse(head);
  const right = parse(tail);
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? missing !== 0 : missing < 0) return undefined;
  const words = [...left, ...new Array<number>(tail === undefined ? 0 : missing).fill(0), ...right];
  return words.length === 8 && words.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? words : undefined;
}

/**
 * GET over https whose DNS answer is checked when the connection is made, so the address
 * connected to is exactly the address that was checked (no DNS-rebinding window between
 * the check and the fetch). Redirects are not followed.
 */
export function publicOnlyFetch(url: URL, init: { headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: "GET",
        headers: init.headers,
        signal: init.signal,
        lookup: ((hostname: string, options: LookupOptions, callback: (...args: unknown[]) => void) => {
          dnsLookupCallback(hostname, { family: options.family ?? 0, all: true }, (error, addresses) => {
            if (error) return callback(error);
            const list = addresses as LookupAddress[];
            if (!list.length || list.some((x) => isPrivateAddress(x.address))) {
              return callback(new Error("host resolves to a private address"));
            }
            if (options.all) return callback(null, list);
            callback(null, list[0]!.address, list[0]!.family);
          });
        }) as unknown as typeof dnsLookupCallback,
      },
      (res) => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
        const status = res.statusCode ?? 502;
        const body = status === 204 || status === 304 ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
        resolve(new Response(body, { status, headers }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Cache lifetime from Cache-Control max-age, clamped to 5 minutes .. 24 hours (default 1 hour). */
function cacheSeconds(header: string | null): number {
  const maxAge = header?.match(/max-age=(\d+)/i)?.[1];
  if (header && /no-store|no-cache/i.test(header)) return 300;
  const seconds = maxAge ? Number(maxAge) : 3600;
  return Math.min(Math.max(seconds, 300), 86400);
}

async function readLimited(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
