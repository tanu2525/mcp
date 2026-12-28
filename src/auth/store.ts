/**
 * Persistence for the OAuth layer. Two implementations share this interface:
 * MemoryAuthStore (tests, local development) and MongoAuthStore (production).
 *
 * Nothing secret is stored in clear: codes, tokens and client secrets are kept as
 * SHA-256 hashes; customer Authkey keys are AES-256-GCM encrypted (see crypto.ts).
 * Every record that can expire has `expiresAt`; Mongo removes them with TTL indexes,
 * and every reader also checks expiry itself.
 */

export type TokenEndpointAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export interface ClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: TokenEndpointAuthMethod;
  /** SHA-256 of the client secret, for confidential DCR clients. */
  clientSecretHash?: string;
  /** dcr: registered here. cimd: fetched from its client ID metadata document URL (cached). */
  source: "dcr" | "cimd";
  clientUri?: string;
  createdAt: Date;
  /** Cache expiry for CIMD clients; unset for registered clients. */
  expiresAt?: Date;
}

/** An authorization request waiting for the customer to sign in. */
export interface PendingAuthorization {
  id: string;
  clientId: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  scopes: string[];
  resource: string;
  /** Anti-CSRF token of the sign-in form (short-lived, not a credential). */
  csrf: string;
  failedAttempts: number;
  expiresAt: Date;
}

export interface AuthCodeRecord {
  codeHash: string;
  clientId: string;
  customerId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource: string;
  /** Token family created when the code was redeemed (to revoke it if the code is replayed). */
  familyId: string;
  used: boolean;
  expiresAt: Date;
}

export interface TokenRecord {
  tokenHash: string;
  kind: "access" | "refresh";
  customerId: string;
  clientId: string;
  scopes: string[];
  resource: string;
  /** All tokens descending from one authorization share a family; revoking it ends the grant. */
  familyId: string;
  expiresAt: Date;
  revoked: boolean;
  /** Refresh tokens are single-use: set once exchanged. */
  used: boolean;
}

export interface CustomerRecord {
  customerId: string;
  /** Authkey account email (lowercase), as reported by Authkey for the key. */
  email: string;
  /** AES-256-GCM encrypted Authkey API key. */
  encryptedKey: string;
  /** SHA-256 of the key: detects key changes without decrypting. */
  keyHash: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthStore {
  saveClient(client: ClientRecord): Promise<void>;
  getClient(clientId: string): Promise<ClientRecord | undefined>;

  savePending(pending: PendingAuthorization): Promise<void>;
  getPending(id: string): Promise<PendingAuthorization | undefined>;
  /** Adds one failed sign-in and returns the new count. */
  recordFailedAttempt(id: string): Promise<number>;
  deletePending(id: string): Promise<void>;

  saveCode(code: AuthCodeRecord): Promise<void>;
  /**
   * Marks a code used and returns it. Returns `{ replayed }` with the record when it had
   * already been used, and undefined when it does not exist.
   */
  consumeCode(codeHash: string): Promise<{ record: AuthCodeRecord; replayed: boolean } | undefined>;

  saveToken(token: TokenRecord): Promise<void>;
  getToken(tokenHash: string): Promise<TokenRecord | undefined>;
  /** Marks a refresh token used; same replay semantics as consumeCode. */
  consumeRefreshToken(tokenHash: string): Promise<{ record: TokenRecord; replayed: boolean } | undefined>;
  revokeToken(tokenHash: string): Promise<void>;
  revokeFamily(familyId: string): Promise<void>;
  revokeCustomer(customerId: string): Promise<void>;

  /** Creates the customer for this email, or updates its key. */
  upsertCustomer(email: string, data: { encryptedKey: string; keyHash: string; newCustomerId: string }): Promise<CustomerRecord>;
  getCustomer(customerId: string): Promise<CustomerRecord | undefined>;
  findCustomerByEmail(email: string): Promise<CustomerRecord | undefined>;
  deleteCustomer(customerId: string): Promise<void>;

  close(): Promise<void>;
}

const live = <T extends { expiresAt?: Date }>(r: T | undefined, now = Date.now()): T | undefined =>
  r && (!r.expiresAt || r.expiresAt.getTime() > now) ? r : undefined;

/** In-memory store. Lost on restart and not shared between processes: tests and development only. */
export class MemoryAuthStore implements AuthStore {
  private readonly clients = new Map<string, ClientRecord>();
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly codes = new Map<string, AuthCodeRecord>();
  private readonly tokens = new Map<string, TokenRecord>();
  private readonly customers = new Map<string, CustomerRecord>();

  async saveClient(client: ClientRecord) {
    this.clients.set(client.clientId, structuredClone(client));
  }
  async getClient(clientId: string) {
    return clone(live(this.clients.get(clientId)));
  }

  async savePending(p: PendingAuthorization) {
    this.pending.set(p.id, structuredClone(p));
  }
  async getPending(id: string) {
    return clone(live(this.pending.get(id)));
  }
  async recordFailedAttempt(id: string) {
    const p = this.pending.get(id);
    if (!p) return Number.MAX_SAFE_INTEGER;
    p.failedAttempts += 1;
    return p.failedAttempts;
  }
  async deletePending(id: string) {
    this.pending.delete(id);
  }

  async saveCode(code: AuthCodeRecord) {
    this.codes.set(code.codeHash, structuredClone(code));
  }
  async consumeCode(codeHash: string) {
    const code = this.codes.get(codeHash);
    if (!code) return undefined;
    const replayed = code.used;
    code.used = true;
    return { record: structuredClone(code), replayed };
  }

  async saveToken(token: TokenRecord) {
    this.tokens.set(token.tokenHash, structuredClone(token));
    this.sweep();
  }
  async getToken(tokenHash: string) {
    return clone(this.tokens.get(tokenHash));
  }
  async consumeRefreshToken(tokenHash: string) {
    const t = this.tokens.get(tokenHash);
    if (!t || t.kind !== "refresh") return undefined;
    const replayed = t.used;
    t.used = true;
    return { record: structuredClone(t), replayed };
  }
  async revokeToken(tokenHash: string) {
    const t = this.tokens.get(tokenHash);
    if (t) t.revoked = true;
  }
  async revokeFamily(familyId: string) {
    for (const t of this.tokens.values()) if (t.familyId === familyId) t.revoked = true;
  }
  async revokeCustomer(customerId: string) {
    for (const t of this.tokens.values()) if (t.customerId === customerId) t.revoked = true;
  }

  async upsertCustomer(email: string, data: { encryptedKey: string; keyHash: string; newCustomerId: string }) {
    const now = new Date();
    const existing = [...this.customers.values()].find((c) => c.email === email);
    const record: CustomerRecord = existing
      ? { ...existing, encryptedKey: data.encryptedKey, keyHash: data.keyHash, updatedAt: now }
      : { customerId: data.newCustomerId, email, encryptedKey: data.encryptedKey, keyHash: data.keyHash, createdAt: now, updatedAt: now };
    this.customers.set(record.customerId, record);
    return structuredClone(record);
  }
  async getCustomer(customerId: string) {
    return clone(this.customers.get(customerId));
  }
  async findCustomerByEmail(email: string) {
    return clone([...this.customers.values()].find((c) => c.email === email));
  }
  async deleteCustomer(customerId: string) {
    this.customers.delete(customerId);
  }

  async close() {}

  /** Drops expired entries so a long-running dev server does not grow forever. */
  private sweep() {
    const now = Date.now();
    for (const map of [this.pending, this.codes, this.tokens] as Map<string, { expiresAt?: Date }>[]) {
      for (const [k, v] of map) if (v.expiresAt && v.expiresAt.getTime() <= now) map.delete(k);
    }
  }
}

function clone<T>(value: T | undefined): T | undefined {
  return value === undefined ? undefined : structuredClone(value);
}
