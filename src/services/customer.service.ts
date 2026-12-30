import type { AuthStore, CustomerRecord } from "../auth/store.js";
import { CredentialCipher, newId, sha256 } from "../auth/crypto.js";
import { AppError } from "../utils/errors.js";
import type { Logger } from "../utils/logger.js";
import type { AuthkeyApi } from "./authkey.service.js";

/**
 * Customer accounts: each customer connects their own Authkey account.
 *
 * - connect(): checks an API key + email with Authkey (getbalance.php reports the
 *   account email for a key, as the production Zendesk integration checks it), then
 *   stores the key encrypted. The customer is identified by that Authkey account email.
 * - apiFor(): returns an Authkey client bound to ONE customer's key. Tools only ever get
 *   this client, never the key, and a token can only reach its own customer.
 * - disconnect(): deletes the stored key and revokes every token of the customer.
 */

export type AuthkeyApiFactory = (apiKey: string) => AuthkeyApi;

interface CachedApi {
  keyHash: string;
  api: AuthkeyApi;
}

const MAX_CACHED = 5000;

export class CustomerService {
  /** One client per customer, so per-account state (the duplicate-send guard) survives across requests. */
  private readonly cache = new Map<string, CachedApi>();

  constructor(
    private readonly store: AuthStore,
    private readonly cipher: CredentialCipher,
    private readonly apiFactory: AuthkeyApiFactory,
    private readonly logger: Logger,
  ) {}

  /** Checks with Authkey that the key belongs to the account with this email. Returns the email, lowercase. */
  async verifyOwnership(apiKey: string, email: string): Promise<string> {
    const wanted = email.trim().toLowerCase();
    const account = await this.apiFactory(apiKey).getAccount();
    if (!account.email || account.email.trim().toLowerCase() !== wanted) {
      // Same message whether the key or the email is wrong: do not reveal which.
      throw new AppError("UNAUTHORIZED", "This API key and email do not match an Authkey account.", {
        internalMessage: "credential check: email mismatch",
      });
    }
    return wanted;
  }

  async connect(apiKey: string, email: string): Promise<CustomerRecord> {
    const wanted = await this.verifyOwnership(apiKey, email);
    const keyHash = sha256(apiKey);
    const previous = await this.store.findCustomerByEmail(wanted);
    const customer = await this.store.upsertCustomer(wanted, {
      encryptedKey: this.cipher.encrypt(apiKey, aad(wanted)),
      keyHash,
      newCustomerId: newId(),
    });
    this.cache.delete(customer.customerId);
    if (previous && previous.keyHash !== keyHash) {
      // A different key for the same account: apps connected with the old key must not
      // silently start acting with the new one. Sign them out; the caller then issues
      // tokens for this sign-in only.
      await this.store.revokeCustomer(customer.customerId);
      this.logger.warn("customer_key_changed", { customerId: customer.customerId, detail: "Earlier connections were signed out." });
    }
    this.logger.info("customer_connected", { customerId: customer.customerId });
    return customer;
  }

  async apiFor(customerId: string): Promise<AuthkeyApi> {
    const customer = await this.store.getCustomer(customerId);
    if (!customer) {
      this.cache.delete(customerId);
      throw new AppError("UNAUTHORIZED", "This Authkey account is no longer connected. Reconnect it in your AI app.");
    }
    const cached = this.cache.get(customerId);
    if (cached && cached.keyHash === customer.keyHash) return cached.api;

    let apiKey: string;
    try {
      apiKey = this.cipher.decrypt(customer.encryptedKey, aad(customer.email));
    } catch (error) {
      this.logger.error("credential_decrypt_failed", { customerId, error });
      throw new AppError("INTERNAL_ERROR", "The stored Authkey credentials could not be read. Reconnect your account.");
    }
    const api = this.apiFactory(apiKey);
    if (this.cache.size >= MAX_CACHED) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(customerId, { keyHash: customer.keyHash, api });
    return api;
  }

  async getCustomer(customerId: string): Promise<CustomerRecord | undefined> {
    return this.store.getCustomer(customerId);
  }

  /** Disconnect from the web page: the visitor proves ownership with the account's key and email. */
  async disconnectWithCredentials(apiKey: string, email: string): Promise<boolean> {
    const owner = await this.verifyOwnership(apiKey, email);
    const customer = await this.store.findCustomerByEmail(owner);
    if (!customer) return false;
    await this.disconnect(customer.customerId);
    return true;
  }

  async disconnect(customerId: string): Promise<void> {
    await this.store.revokeCustomer(customerId);
    await this.store.deleteCustomer(customerId);
    this.cache.delete(customerId);
    this.logger.info("customer_disconnected", { customerId });
  }
}

/** Binds the ciphertext to its account, so a stored key cannot be swapped onto another customer. */
const aad = (email: string) => `authkey-customer:${email}`;
