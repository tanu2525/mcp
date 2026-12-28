import type { NextFunction, Request, Response } from "express";

/**
 * Small fixed-window rate limiter, in memory, per client IP.
 * Enough to slow down credential guessing on the sign-in form and abuse of the
 * registration and token endpoints on one instance. With several instances, put a
 * shared limiter (proxy, gateway or Redis) in front as well.
 */
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Counts one hit; returns seconds to wait when over the limit, else 0. */
  hit(key: string, now = Date.now()): number {
    let entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      if (this.hits.size > 50_000) this.prune(now);
      entry = { count: 0, resetAt: now + this.windowMs };
      this.hits.set(key, entry);
    }
    entry.count += 1;
    return entry.count > this.limit ? Math.ceil((entry.resetAt - now) / 1000) : 0;
  }

  middleware(onLimited: (req: Request, res: Response, retryAfter: number) => void) {
    return (req: Request, res: Response, next: NextFunction) => {
      const wait = this.hit(req.ip ?? "unknown");
      if (wait > 0) {
        res.set("Retry-After", String(wait));
        onLimited(req, res, wait);
        return;
      }
      next();
    };
  }

  private prune(now: number) {
    for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
  }
}
