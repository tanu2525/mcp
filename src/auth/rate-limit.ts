import type { NextFunction, Request, Response } from "express";
import { sha256 } from "./crypto.js";
import type { SharedState } from "./shared-state.js";

/**
 * Fixed-window rate limiter over SharedState. With MongoDB the counts are shared by
 * every server instance and survive restarts. Keys are hashed before storage, so client
 * IPs and customer IDs are not written to the database in clear.
 */
export class RateLimiter {
  constructor(
    private readonly state: SharedState,
    /** Distinguishes limiters that share the state, e.g. "signin". */
    private readonly name: string,
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Counts one hit; returns seconds to wait when over the limit, else 0. */
  async hit(key: string, now = Date.now()): Promise<number> {
    const { count, resetAt } = await this.state.hit(`${this.name}:${sha256(key)}`, this.windowMs, now);
    return count > this.limit ? Math.max(1, Math.ceil((resetAt - now) / 1000)) : 0;
  }

  /**
   * Express middleware keyed by client IP (or `keyOf`). Errors from the store go to the
   * error handler (fail closed): a limiter that cannot count does not let traffic through.
   */
  middleware(
    onLimited: (req: Request, res: Response, retryAfter: number) => void,
    keyOf: (req: Request) => string = (req) => req.ip ?? "unknown",
  ) {
    return async (req: Request, res: Response, next: NextFunction) => {
      const wait = await this.hit(keyOf(req));
      if (wait > 0) {
        res.set("Retry-After", String(wait));
        onLimited(req, res, wait);
        return;
      }
      next();
    };
  }
}
