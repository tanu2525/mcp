import { MongoClient, type Collection, type Db } from "mongodb";
import type {
  AuthCodeRecord,
  AuthStore,
  ClientRecord,
  CustomerRecord,
  PendingAuthorization,
  TokenRecord,
} from "./store.js";

/**
 * MongoDB implementation of AuthStore (production).
 *
 * Collections: oauth_clients, oauth_pending, oauth_codes, oauth_tokens, customers.
 * Expiring records carry `expiresAt` with a TTL index, so MongoDB deletes them; readers
 * still check expiry because TTL cleanup runs only about once a minute.
 * Single-use codes and refresh tokens are consumed with one atomic findOneAndUpdate,
 * so two parallel redemptions cannot both succeed.
 */

const NO_ID = { projection: { _id: 0 } } as const;

export class MongoAuthStore implements AuthStore {
  private constructor(
    private readonly client: MongoClient,
    private readonly db: Db,
  ) {}

  static async connect(uri: string, dbName: string): Promise<MongoAuthStore> {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000, appName: "authkey-mcp" });
    await client.connect();
    const store = new MongoAuthStore(client, client.db(dbName));
    await store.ensureIndexes();
    return store;
  }

  private get clients(): Collection<ClientRecord> {
    return this.db.collection<ClientRecord>("oauth_clients");
  }
  private get pending(): Collection<PendingAuthorization> {
    return this.db.collection<PendingAuthorization>("oauth_pending");
  }
  private get codes(): Collection<AuthCodeRecord> {
    return this.db.collection<AuthCodeRecord>("oauth_codes");
  }
  private get tokens(): Collection<TokenRecord> {
    return this.db.collection<TokenRecord>("oauth_tokens");
  }
  private get customers(): Collection<CustomerRecord> {
    return this.db.collection<CustomerRecord>("customers");
  }

  async ensureIndexes(): Promise<void> {
    const ttl = { expireAfterSeconds: 0 };
    await Promise.all([
      this.clients.createIndex({ clientId: 1 }, { unique: true }),
      this.clients.createIndex({ expiresAt: 1 }, ttl),
      this.pending.createIndex({ id: 1 }, { unique: true }),
      this.pending.createIndex({ expiresAt: 1 }, ttl),
      this.codes.createIndex({ codeHash: 1 }, { unique: true }),
      this.codes.createIndex({ expiresAt: 1 }, ttl),
      this.tokens.createIndex({ tokenHash: 1 }, { unique: true }),
      this.tokens.createIndex({ familyId: 1 }),
      this.tokens.createIndex({ customerId: 1 }),
      this.tokens.createIndex({ expiresAt: 1 }, ttl),
      this.customers.createIndex({ customerId: 1 }, { unique: true }),
      this.customers.createIndex({ email: 1 }, { unique: true }),
    ]);
  }

  async saveClient(client: ClientRecord) {
    await this.clients.replaceOne({ clientId: client.clientId }, client, { upsert: true });
  }
  async getClient(clientId: string) {
    return notExpired(await this.clients.findOne({ clientId }, NO_ID));
  }

  async savePending(p: PendingAuthorization) {
    await this.pending.insertOne({ ...p });
  }
  async getPending(id: string) {
    return notExpired(await this.pending.findOne({ id }, NO_ID));
  }
  async recordFailedAttempt(id: string) {
    const r = await this.pending.findOneAndUpdate({ id }, { $inc: { failedAttempts: 1 } }, { returnDocument: "after", ...NO_ID });
    return r?.failedAttempts ?? Number.MAX_SAFE_INTEGER;
  }
  async deletePending(id: string) {
    await this.pending.deleteOne({ id });
  }

  async saveCode(code: AuthCodeRecord) {
    await this.codes.insertOne({ ...code });
  }
  async consumeCode(codeHash: string) {
    const before = await this.codes.findOneAndUpdate({ codeHash }, { $set: { used: true } }, { returnDocument: "before", ...NO_ID });
    return before ? { record: { ...before, used: true }, replayed: before.used } : undefined;
  }

  async saveToken(token: TokenRecord) {
    await this.tokens.insertOne({ ...token });
  }
  async getToken(tokenHash: string) {
    return (await this.tokens.findOne({ tokenHash }, NO_ID)) ?? undefined;
  }
  async consumeRefreshToken(tokenHash: string) {
    const before = await this.tokens.findOneAndUpdate(
      { tokenHash, kind: "refresh" },
      { $set: { used: true } },
      { returnDocument: "before", ...NO_ID },
    );
    return before ? { record: { ...before, used: true }, replayed: before.used } : undefined;
  }
  async revokeToken(tokenHash: string) {
    await this.tokens.updateOne({ tokenHash }, { $set: { revoked: true } });
  }
  async revokeFamily(familyId: string) {
    await this.tokens.updateMany({ familyId }, { $set: { revoked: true } });
  }
  async revokeCustomer(customerId: string) {
    await this.tokens.updateMany({ customerId }, { $set: { revoked: true } });
  }

  async upsertCustomer(email: string, data: { encryptedKey: string; keyHash: string; newCustomerId: string }) {
    const now = new Date();
    const r = await this.customers.findOneAndUpdate(
      { email },
      {
        $set: { encryptedKey: data.encryptedKey, keyHash: data.keyHash, updatedAt: now },
        $setOnInsert: { customerId: data.newCustomerId, email, createdAt: now },
      },
      { upsert: true, returnDocument: "after", ...NO_ID },
    );
    if (!r) throw new Error("customer upsert returned nothing");
    return r;
  }
  async getCustomer(customerId: string) {
    return (await this.customers.findOne({ customerId }, NO_ID)) ?? undefined;
  }
  async findCustomerByEmail(email: string) {
    return (await this.customers.findOne({ email }, NO_ID)) ?? undefined;
  }
  async deleteCustomer(customerId: string) {
    await this.customers.deleteOne({ customerId });
  }

  async close() {
    await this.client.close();
  }
}

function notExpired<T extends { expiresAt?: Date }>(r: T | null): T | undefined {
  return r && (!r.expiresAt || r.expiresAt.getTime() > Date.now()) ? r : undefined;
}
