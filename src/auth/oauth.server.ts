import express, { type Request, type Response, type Router } from "express";
import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import { AppError } from "../utils/errors.js";
import type { Logger } from "../utils/logger.js";
import type { CustomerService } from "../services/customer.service.js";
import { isLoopbackRedirect, type ClientRegistry } from "./clients.js";
import { newId, newSecret, pkceChallenge, safeEqual, sha256 } from "./crypto.js";
import { consentPage, disconnectPage, messagePage, sendPage } from "./pages.js";
import { RateLimiter } from "./rate-limit.js";
import type { SharedState } from "./shared-state.js";
import { ALL_SCOPES, parseScopes, type Scope } from "./scopes.js";
import type { AuthStore, ClientRecord, PendingAuthorization } from "./store.js";
import { sameResource, type TokenService } from "./token.service.js";

/**
 * OAuth 2.1 authorization server for the MCP endpoint, following the MCP authorization
 * spec (2026-07-28):
 *
 *   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728 resource metadata
 *   GET  /.well-known/oauth-authorization-server       RFC 8414 server metadata
 *   POST /register                                     RFC 7591 dynamic registration
 *   GET  /authorize, POST /authorize                   sign-in + consent (code + PKCE S256)
 *   POST /token                                        authorization_code, refresh_token
 *   POST /revoke                                       RFC 7009
 *   GET  /disconnect, POST /disconnect                 delete stored key, sign out all apps
 *
 * Authkey has no OAuth of its own, so the customer signs in here with their Authkey
 * account email and API key; the key is checked with Authkey and stored encrypted.
 * The AI app only ever receives this server's tokens, never the Authkey key.
 * Authorization responses always carry `iss` (RFC 9207).
 */

export interface OAuthServerOptions {
  /** Issuer: this server's public origin, e.g. https://mcp.authkey.io */
  issuer: string;
  /** Canonical MCP resource URI, e.g. https://mcp.authkey.io/mcp */
  resource: string;
  mcpPath: string;
  store: AuthStore;
  clients: ClientRegistry;
  tokens: TokenService;
  customers: CustomerService;
  logger: Logger;
  /** Backs the rate limits: MongoDB in production, so limits hold across instances. */
  state: SharedState;
}

const PENDING_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_FAILED_SIGN_INS = 5;

export function resourceMetadataUrl(issuer: string, mcpPath: string): string {
  return `${issuer}/.well-known/oauth-protected-resource${mcpPath}`;
}

export function authorizationServerMetadata(issuer: string) {
  const methods = ["none", "client_secret_post", "client_secret_basic"];
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    revocation_endpoint: `${issuer}/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: methods,
    revocation_endpoint_auth_methods_supported: methods,
    scopes_supported: ALL_SCOPES,
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

export function createOAuthRouter(o: OAuthServerOptions): Router {
  const router = express.Router();
  const form = express.urlencoded({ extended: false, limit: "16kb", parameterLimit: 50 });
  // Per client IP. Sign-in pages are opened from users' browsers; /register and /token are
  // called from AI platforms' servers on behalf of all their users, so those limits are high.
  // Codes and tokens are 256-bit random values, so the token limit is not what stops guessing.
  const signInLimiter = new RateLimiter(o.state, "signin", 30, 15 * 60 * 1000);
  const registerLimiter = new RateLimiter(o.state, "register", 300, 60 * 60 * 1000);
  const tokenLimiter = new RateLimiter(o.state, "token", 1200, 60 * 1000);
  const oauthTooMany = (_req: Request, res: Response) =>
    void res.status(429).json({ error: "too_many_requests", error_description: "Too many requests. Try again later." });
  const pageTooMany = (_req: Request, res: Response) =>
    sendPage(res, 429, messagePage("Too many attempts", "Too many sign-in attempts from your network. Wait a few minutes and start again."));

  // ------------------------------------------------------------------ discovery
  const metadata = authorizationServerMetadata(o.issuer);
  const protectedResource = {
    resource: o.resource,
    authorization_servers: [o.issuer],
    scopes_supported: ALL_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "Authkey",
  };
  const json = (body: unknown) => (_req: Request, res: Response) => {
    res.set({ "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=3600" }).json(body);
  };
  // Browser-based MCP clients call these from JavaScript. They use no cookies, so any origin may call them.
  const cors = (req: Request, res: Response, next: () => void) => {
    res.set({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
      "Access-Control-Max-Age": "600",
    });
    if (req.method === "OPTIONS") return void res.status(204).end();
    next();
  };
  router.use(["/register", "/token", "/revoke", "/.well-known"], cors);

  router.get("/.well-known/oauth-authorization-server", json(metadata));
  router.get(`/.well-known/oauth-protected-resource${o.mcpPath}`, json(protectedResource));
  router.get("/.well-known/oauth-protected-resource", json(protectedResource));

  // ------------------------------------------------------------------ registration
  router.post("/register", registerLimiter.middleware(oauthTooMany), async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    try {
      res.status(201).json(await o.clients.register(req.body));
    } catch (error) {
      sendOAuthError(res, error, o.logger);
    }
  });

  // ------------------------------------------------------------------ authorize (show sign-in)
  router.get("/authorize", signInLimiter.middleware(pageTooMany), async (req: Request, res: Response) => {
    const q = req.query as Record<string, unknown>;
    const clientId = str(q.client_id);
    if (!clientId) return sendPage(res, 400, messagePage("Cannot connect", "The request is missing client_id."));

    let client: ClientRecord | undefined;
    try {
      client = await o.clients.resolve(clientId);
    } catch (error) {
      const why = error instanceof OAuthError ? error.message : "The app could not be identified.";
      return sendPage(res, 400, messagePage("Cannot connect", why));
    }
    if (!client) return sendPage(res, 400, messagePage("Cannot connect", "This app is not registered with the Authkey MCP server."));

    // Until the redirect URI is known to belong to the client, errors are shown here, never redirected.
    let redirectUri = str(q.redirect_uri);
    if (!redirectUri && client.redirectUris.length === 1) redirectUri = client.redirectUris[0];
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
      return sendPage(res, 400, messagePage("Cannot connect", "The redirect address is not registered for this app."));
    }
    const state = str(q.state);
    // Malformed requests get an error page, not a redirect: anyone can register a client, so
    // redirecting before the user has interacted would make this an open redirector (RFC 9700 4.11.2).
    const fail = (error: string, description: string) => {
      o.logger.warn("oauth_authorize_rejected", { clientId: client.clientId, error });
      return sendPage(res, 400, messagePage("Cannot connect", `${description} (${error})`));
    };

    if (str(q.response_type) !== "code") return fail("unsupported_response_type", "Only response_type=code is supported.");
    const challenge = str(q.code_challenge);
    if (!challenge || str(q.code_challenge_method) !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      return fail("invalid_request", "PKCE is required: send code_challenge with code_challenge_method=S256.");
    }
    const resourceParam = str(q.resource);
    if (resourceParam !== undefined && !sameResource(resourceParam, o.resource)) {
      return fail("invalid_target", `This server only issues tokens for ${o.resource}.`);
    }
    const scopeParam = str(q.scope);
    const scopes = scopeParam ? parseScopes(scopeParam) : ALL_SCOPES;
    if (!scopes.length) return fail("invalid_scope", `Supported scopes: ${ALL_SCOPES.join(" ")}.`);

    const pending: PendingAuthorization = {
      id: newId(),
      clientId: client.clientId,
      redirectUri,
      codeChallenge: challenge,
      scopes,
      resource: o.resource,
      csrf: newSecret("", 24),
      failedAttempts: 0,
      expiresAt: new Date(Date.now() + PENDING_TTL_MS),
      ...(state !== undefined ? { state } : {}),
    };
    await o.store.savePending(pending);
    showConsent(res, client, pending);
  });

  // ------------------------------------------------------------------ authorize (submit)
  router.post("/authorize", signInLimiter.middleware(pageTooMany), form, async (req: Request, res: Response) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const requestId = str(b.request_id);
    const pending = requestId ? await o.store.getPending(requestId) : undefined;
    if (!pending) {
      return sendPage(res, 400, messagePage("Sign-in expired", "This sign-in page has expired. Start the connection again from your AI app."));
    }
    if (!safeEqual(str(b.csrf) ?? "", pending.csrf)) {
      return sendPage(res, 400, messagePage("Cannot connect", "The form could not be verified. Start the connection again from your AI app."));
    }
    const client = await o.clients.resolve(pending.clientId).catch(() => undefined);
    if (!client) return sendPage(res, 400, messagePage("Cannot connect", "This app is no longer registered."));

    const back = (params: Record<string, string | undefined>) =>
      redirectTo(res, pending.redirectUri, { ...params, state: pending.state, iss: o.issuer });

    if (str(b.decision) !== "approve") {
      await o.store.deletePending(pending.id);
      o.logger.info("oauth_denied", { clientId: pending.clientId });
      return back({ error: "access_denied", error_description: "The user cancelled the connection." });
    }

    const email = str(b.email)?.trim() ?? "";
    const apiKey = str(b.api_key)?.trim() ?? "";
    const chosen = list(b.scope).filter((s): s is Scope => pending.scopes.includes(s as Scope));
    const again = (error: string) => showConsent(res, client, pending, { error, email });

    if (!chosen.length) return again("Choose at least one permission.");
    if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(email) || email.length > 254) return again("Enter a valid email address.");
    if (!/^\S{8,200}$/.test(apiKey)) return again("Enter your Authkey API key.");

    let customerId: string;
    try {
      customerId = (await o.customers.connect(apiKey, email)).customerId;
    } catch (error) {
      if (error instanceof AppError && error.code === "UNAUTHORIZED") {
        const failures = await o.store.recordFailedAttempt(pending.id);
        o.logger.warn("oauth_sign_in_failed", { clientId: pending.clientId, failures });
        if (failures >= MAX_FAILED_SIGN_INS) {
          await o.store.deletePending(pending.id);
          return back({ error: "access_denied", error_description: "Too many failed sign-in attempts." });
        }
        return again(error.publicMessage);
      }
      o.logger.error("oauth_sign_in_error", { clientId: pending.clientId, error });
      return again("Authkey could not be reached to check your key. Please try again.");
    }

    const code = newSecret("akm_ac_");
    await o.store.saveCode({
      codeHash: sha256(code),
      clientId: pending.clientId,
      customerId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scopes: chosen,
      resource: pending.resource,
      familyId: newId(),
      used: false,
      expiresAt: new Date(Date.now() + CODE_TTL_MS),
    });
    await o.store.deletePending(pending.id);
    o.logger.info("oauth_authorized", { clientId: pending.clientId, customerId, scopes: chosen });
    back({ code });
  });

  // ------------------------------------------------------------------ token
  router.post("/token", tokenLimiter.middleware(oauthTooMany), form, async (req: Request, res: Response) => {
    res.set({ "Cache-Control": "no-store", Pragma: "no-cache" });
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const client = await authenticateClient(req, o.clients);
      const grant = str(b.grant_type);

      if (grant === "authorization_code") {
        const code = str(b.code);
        const verifier = str(b.code_verifier);
        if (!code || !verifier) throw new OAuthError(OAuthErrorCode.InvalidRequest, "code and code_verifier are required.");
        const invalid = () => new OAuthError(OAuthErrorCode.InvalidGrant, "The authorization code is invalid or expired.");

        const consumed = code.startsWith("akm_ac_") ? await o.store.consumeCode(sha256(code)) : undefined;
        if (!consumed) throw invalid();
        const { record, replayed } = consumed;
        if (replayed) {
          // A code used twice may have been intercepted: revoke what the first use issued.
          await o.store.revokeFamily(record.familyId);
          o.logger.warn("authorization_code_replayed", { clientId: client.clientId });
          throw invalid();
        }
        if (record.expiresAt.getTime() <= Date.now() || record.clientId !== client.clientId) throw invalid();
        const redirectUri = str(b.redirect_uri);
        if (redirectUri !== undefined && redirectUri !== record.redirectUri) throw invalid();
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !safeEqual(pkceChallenge(verifier), record.codeChallenge)) {
          throw new OAuthError(OAuthErrorCode.InvalidGrant, "PKCE verification failed.");
        }
        const resourceParam = str(b.resource);
        if (resourceParam !== undefined && !sameResource(resourceParam, record.resource)) {
          throw new OAuthError(OAuthErrorCode.InvalidTarget, "The resource does not match the authorization request.");
        }
        const tokens = await o.tokens.issue({
          customerId: record.customerId,
          clientId: client.clientId,
          scopes: record.scopes as Scope[],
          resource: record.resource,
          familyId: record.familyId,
        });
        o.logger.info("oauth_tokens_issued", { clientId: client.clientId, customerId: record.customerId, grant });
        return void res.json(tokens);
      }

      if (grant === "refresh_token") {
        const refreshToken = str(b.refresh_token);
        if (!refreshToken) throw new OAuthError(OAuthErrorCode.InvalidRequest, "refresh_token is required.");
        const scopeParam = str(b.scope);
        const resourceParam = str(b.resource);
        const tokens = await o.tokens.refresh(refreshToken, client.clientId, {
          ...(scopeParam ? { scopes: parseScopes(scopeParam) } : {}),
          ...(resourceParam !== undefined ? { resource: resourceParam } : {}),
        });
        return void res.json(tokens);
      }

      throw new OAuthError(OAuthErrorCode.UnsupportedGrantType, "Supported grant types: authorization_code, refresh_token.");
    } catch (error) {
      sendOAuthError(res, error, o.logger);
    }
  });

  // ------------------------------------------------------------------ revoke
  router.post("/revoke", tokenLimiter.middleware(oauthTooMany), form, async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    try {
      const client = await authenticateClient(req, o.clients);
      const token = str((req.body as Record<string, unknown> | undefined)?.token);
      if (!token) throw new OAuthError(OAuthErrorCode.InvalidRequest, "token is required.");
      await o.tokens.revoke(token, client.clientId);
      res.status(200).end();
    } catch (error) {
      sendOAuthError(res, error, o.logger);
    }
  });

  // ------------------------------------------------------------------ disconnect page
  router.get("/disconnect", (_req: Request, res: Response) => sendPage(res, 200, disconnectPage({})));
  router.post("/disconnect", signInLimiter.middleware(pageTooMany), form, async (req: Request, res: Response) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const email = str(b.email)?.trim() ?? "";
    const apiKey = str(b.api_key)?.trim() ?? "";
    if (!email || !apiKey) return sendPage(res, 400, disconnectPage({ error: "Enter your account email and API key." }));
    try {
      await o.customers.disconnectWithCredentials(apiKey, email);
      // Same answer whether or not the account was connected: do not reveal which accounts use this server.
      sendPage(res, 200, disconnectPage({ done: true }));
    } catch (error) {
      const message =
        error instanceof AppError && error.code === "UNAUTHORIZED"
          ? error.publicMessage
          : "Authkey could not be reached to check your key. Please try again.";
      sendPage(res, 400, disconnectPage({ error: message }));
    }
  });

  return router;
}

function showConsent(res: Response, client: ClientRecord, pending: PendingAuthorization, extra: { error?: string; email?: string } = {}) {
  const redirect = new URL(pending.redirectUri);
  sendPage(
    res,
    extra.error ? 400 : 200,
    consentPage({
      requestId: pending.id,
      csrf: pending.csrf,
      clientName: client.clientName,
      redirectHost: redirect.host,
      loopbackRedirect: isLoopbackRedirect(pending.redirectUri),
      scopes: pending.scopes as Scope[],
      ...extra,
    }),
    [redirect.origin],
  );
}

/** Client authentication at the token and revocation endpoints. */
async function authenticateClient(req: Request, clients: ClientRegistry): Promise<ClientRecord> {
  const b = (req.body ?? {}) as Record<string, unknown>;
  let clientId = str(b.client_id);
  let secret = str(b.client_secret);
  const header = req.headers.authorization;
  if (header?.startsWith("Basic ")) {
    if (secret) throw new OAuthError(OAuthErrorCode.InvalidRequest, "Use one client authentication method.");
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const sep = decoded.indexOf(":");
    if (sep < 0) throw new OAuthError(OAuthErrorCode.InvalidClient, "Malformed client credentials.");
    let headerId: string;
    try {
      headerId = decodeURIComponent(decoded.slice(0, sep));
      secret = decodeURIComponent(decoded.slice(sep + 1));
    } catch {
      throw new OAuthError(OAuthErrorCode.InvalidClient, "Malformed client credentials.");
    }
    if (clientId && clientId !== headerId) throw new OAuthError(OAuthErrorCode.InvalidClient, "client_id mismatch.");
    clientId = headerId;
  }
  if (!clientId) throw new OAuthError(OAuthErrorCode.InvalidClient, "client_id is required.");
  const client = await clients.resolve(clientId);
  if (!client) throw new OAuthError(OAuthErrorCode.InvalidClient, "Unknown client.");
  if (client.tokenEndpointAuthMethod !== "none") {
    if (!secret || !client.clientSecretHash || !safeEqual(sha256(secret), client.clientSecretHash)) {
      throw new OAuthError(OAuthErrorCode.InvalidClient, "Client authentication failed.");
    }
  }
  return client;
}

function sendOAuthError(res: Response, error: unknown, logger: Logger): void {
  if (error instanceof OAuthError) {
    const status = error.code === OAuthErrorCode.InvalidClient ? 401 : 400;
    res.status(status).json(error.toResponseObject());
    return;
  }
  logger.error("oauth_endpoint_error", { error });
  res.status(500).json({ error: "server_error", error_description: "Internal error." });
}

/** 302 to the client's redirect URI with extra query parameters (existing ones are kept). */
function redirectTo(res: Response, redirectUri: string, params: Record<string, string | undefined>): void {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  res.set("Cache-Control", "no-store").redirect(302, url.toString());
}

/** A single string parameter; repeated parameters are refused (undefined). */
function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function list(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

