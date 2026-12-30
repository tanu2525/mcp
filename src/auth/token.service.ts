import { OAuthError, OAuthErrorCode, type AuthInfo, type OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { newId, newSecret, sha256 } from "./crypto.js";
import type { AuthStore, TokenRecord } from "./store.js";
import type { Scope } from "./scopes.js";
import type { Logger } from "../utils/logger.js";

/**
 * Access and refresh tokens.
 *
 * Tokens are opaque random strings; only their SHA-256 hash is stored. Access tokens are
 * short-lived (ACCESS_TOKEN_TTL_SECONDS). Refresh tokens are single-use and rotated on
 * every refresh (OAuth 2.1 for public clients): presenting a used refresh token again is
 * treated as theft and revokes the whole grant (token family).
 * Every token is bound to the resource (audience) it was issued for.
 */

export const ACCESS_PREFIX = "akm_at_";
export const REFRESH_PREFIX = "akm_rt_";

export interface IssuedTokens {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export interface Grant {
  customerId: string;
  clientId: string;
  scopes: Scope[];
  resource: string;
  familyId?: string;
}

/** Extra fields this server puts on AuthInfo for the MCP handler. */
export interface AuthkeyAuthExtra extends Record<string, unknown> {
  customerId: string;
  /** The grant (one sign-in by one app) the token belongs to. */
  familyId: string;
}

export class TokenService implements OAuthTokenVerifier {
  constructor(
    private readonly store: AuthStore,
    private readonly ttl: { accessSeconds: number; refreshSeconds: number },
    private readonly logger: Logger,
  ) {}

  async issue(grant: Grant): Promise<IssuedTokens> {
    const familyId = grant.familyId ?? newId();
    const access = newSecret(ACCESS_PREFIX);
    const refresh = newSecret(REFRESH_PREFIX);
    const now = Date.now();
    const base = {
      customerId: grant.customerId,
      clientId: grant.clientId,
      scopes: grant.scopes,
      resource: grant.resource,
      familyId,
      revoked: false,
      used: false,
    };
    await this.store.saveToken({
      ...base,
      tokenHash: sha256(access),
      kind: "access",
      expiresAt: new Date(now + this.ttl.accessSeconds * 1000),
    });
    await this.store.saveToken({
      ...base,
      tokenHash: sha256(refresh),
      kind: "refresh",
      expiresAt: new Date(now + this.ttl.refreshSeconds * 1000),
    });
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: this.ttl.accessSeconds,
      refresh_token: refresh,
      scope: grant.scopes.join(" "),
    };
  }

  /** OAuthTokenVerifier for the SDK's bearer middleware. */
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const record = token.startsWith(ACCESS_PREFIX) ? await this.store.getToken(sha256(token)) : undefined;
    if (!record || record.kind !== "access" || record.revoked || record.expiresAt.getTime() <= Date.now()) {
      throw new OAuthError(OAuthErrorCode.InvalidToken, "The access token is invalid, expired or revoked.");
    }
    const extra: AuthkeyAuthExtra = { customerId: record.customerId, familyId: record.familyId };
    return {
      token,
      clientId: record.clientId,
      scopes: record.scopes,
      expiresAt: Math.floor(record.expiresAt.getTime() / 1000),
      resource: new URL(record.resource),
      extra,
    };
  }

  /** Exchanges a refresh token for a new pair (rotation). */
  async refresh(refreshToken: string, clientId: string, requested: { scopes?: Scope[]; resource?: string }): Promise<IssuedTokens> {
    const consumed = refreshToken.startsWith(REFRESH_PREFIX) ? await this.store.consumeRefreshToken(sha256(refreshToken)) : undefined;
    const invalid = () => new OAuthError(OAuthErrorCode.InvalidGrant, "The refresh token is invalid, expired or revoked.");
    if (!consumed) throw invalid();
    const { record, replayed } = consumed;

    if (record.clientId !== clientId) throw invalid();
    if (replayed) {
      // A rotated-away refresh token came back: someone else may hold a copy. End the grant.
      await this.store.revokeFamily(record.familyId);
      this.logger.warn("refresh_token_replayed", { clientId, customerId: record.customerId });
      throw invalid();
    }
    if (record.revoked || record.expiresAt.getTime() <= Date.now()) throw invalid();
    if (requested.resource && !sameResource(requested.resource, record.resource)) {
      throw new OAuthError(OAuthErrorCode.InvalidTarget, "The resource does not match the original authorization.");
    }
    const scopes = requested.scopes?.length ? requested.scopes : (record.scopes as Scope[]);
    if (scopes.some((s) => !record.scopes.includes(s))) {
      throw new OAuthError(OAuthErrorCode.InvalidScope, "A refresh cannot add scopes that were not granted.");
    }
    return this.issue({ customerId: record.customerId, clientId, scopes, resource: record.resource, familyId: record.familyId });
  }

  /** RFC 7009: revokes the grant the token belongs to. Unknown tokens are ignored. */
  async revoke(token: string, clientId: string): Promise<void> {
    const record: TokenRecord | undefined = await this.store.getToken(sha256(token));
    if (!record || record.clientId !== clientId) return;
    await this.store.revokeFamily(record.familyId);
  }
}

/** Resource URIs compare as strings, ignoring a trailing slash and any fragment. */
export function sameResource(a: string, b: string): boolean {
  const norm = (v: string) => v.replace(/#.*$/, "").replace(/\/$/, "");
  return norm(a) === norm(b);
}
