import type { Env } from "../config/env.js";
import { CustomerService, type AuthkeyApiFactory } from "../services/customer.service.js";
import type { Logger } from "../utils/logger.js";
import type { OAuthComponents } from "../mcp/transports/http.js";
import { ClientRegistry } from "./clients.js";
import { CredentialCipher } from "./crypto.js";
import { MongoAuthStore } from "./mongo.store.js";
import { MemoryAuthStore, type AuthStore } from "./store.js";
import { MemorySharedState, type SharedState } from "./shared-state.js";
import { TokenService } from "./token.service.js";

/** Builds the OAuth layer from the environment (AUTH_MODE=oauth). */
export async function createOAuthComponents(env: Env, logger: Logger, apiFactory: AuthkeyApiFactory): Promise<OAuthComponents> {
  let store: AuthStore;
  let state: SharedState;
  if (env.AUTH_STORE === "mongo") {
    const mongo = await MongoAuthStore.connect(env.MONGODB_URI!, env.MONGODB_DB);
    store = mongo;
    state = mongo.state;
    logger.info("auth_store_ready", { store: "mongo", db: env.MONGODB_DB });
  } else {
    store = new MemoryAuthStore();
    state = new MemorySharedState();
    logger.warn("auth_store_memory", { detail: "OAuth data is kept in memory and lost on restart. Development only." });
  }
  const cipher = new CredentialCipher(env.CREDENTIALS_ENCRYPTION_KEY!);
  return {
    store,
    state,
    clients: new ClientRegistry({ store, logger }),
    tokens: new TokenService(store, { accessSeconds: env.ACCESS_TOKEN_TTL_SECONDS, refreshSeconds: env.REFRESH_TOKEN_TTL_SECONDS }, logger),
    customers: new CustomerService(store, cipher, apiFactory, logger),
  };
}
