/**
 * Short-lived state that every server instance must see the same way: rate-limit
 * counters and the duplicate-send guard. In production it lives in MongoDB
 * (MongoSharedState), so limits hold across restarts and across several replicas.
 * MemorySharedState is for STDIO, local development and tests.
 *
 * Keys passed in here are already hashed or opaque: no phone numbers, emails or IPs.
 */

export interface Reservation {
  /** When the send was reserved (ms since epoch). */
  at: number;
  /** Authkey log ID, once the send succeeded. */
  logId?: string;
}

export interface SharedState {
  /**
   * Counts one hit in the fixed window of `windowMs` containing `now`.
   * `amount` counts several at once; a negative amount gives them back.
   * Returns the count including this hit and when the window ends (ms since epoch).
   */
  hit(key: string, windowMs: number, now?: number, amount?: number): Promise<{ count: number; resetAt: number }>;
  /**
   * Atomically reserves `key` for `ttlMs`. Returns undefined when the reservation was made,
   * or the existing live reservation when the key is already taken. `force` overwrites it.
   */
  reserve(key: string, ttlMs: number, options?: { force?: boolean; now?: number }): Promise<Reservation | undefined>;
  /** Attaches the Authkey log ID to a reservation. */
  annotate(key: string, logId: string): Promise<void>;
  /** Drops a reservation (the send definitely did not happen). */
  release(key: string): Promise<void>;
}

const MAX_MEMORY_ENTRIES = 50_000;

export class MemorySharedState implements SharedState {
  private readonly counters = new Map<string, { count: number; resetAt: number }>();
  private readonly reservations = new Map<string, Reservation & { expiresAt: number }>();

  async hit(key: string, windowMs: number, now = Date.now(), amount = 1) {
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const id = `${key}:${windowStart}`;
    let entry = this.counters.get(id);
    if (!entry) {
      if (this.counters.size >= MAX_MEMORY_ENTRIES) prune(this.counters, now, (e) => e.resetAt);
      entry = { count: 0, resetAt: windowStart + windowMs };
      this.counters.set(id, entry);
    }
    entry.count += amount;
    return { count: entry.count, resetAt: entry.resetAt };
  }

  async reserve(key: string, ttlMs: number, options: { force?: boolean; now?: number } = {}) {
    const now = options.now ?? Date.now();
    const existing = this.reservations.get(key);
    if (existing && existing.expiresAt > now && !options.force) {
      return { at: existing.at, ...(existing.logId ? { logId: existing.logId } : {}) };
    }
    if (this.reservations.size >= MAX_MEMORY_ENTRIES) prune(this.reservations, now, (e) => e.expiresAt);
    this.reservations.set(key, { at: now, expiresAt: now + ttlMs });
    return undefined;
  }

  async annotate(key: string, logId: string) {
    const entry = this.reservations.get(key);
    if (entry) entry.logId = logId;
  }

  async release(key: string) {
    this.reservations.delete(key);
  }
}

function prune<T>(map: Map<string, T>, now: number, expiry: (value: T) => number) {
  for (const [k, v] of map) if (expiry(v) <= now) map.delete(k);
  // Still full of live entries: drop the oldest to bound memory.
  while (map.size >= MAX_MEMORY_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
