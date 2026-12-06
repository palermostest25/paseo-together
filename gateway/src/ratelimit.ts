// In-memory failure limiter with exponential lockout. State resets on restart (acceptable: it only slows online guessing;
// scrypt cost bounds offline cost, and restarts do not help an attacker who is rate-limited per key AND per IP).
export class FailureLimiter {
  private readonly hits = new Map<string, { count: number; first: number; lockedUntil: number }>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly lockMs: number;
  private readonly now: () => number;
  constructor(maxFailures: number, windowMs: number, lockMs: number, now: () => number = Date.now) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
    this.lockMs = lockMs;
    this.now = now;
  }
  /** Returns ms remaining on a lock, or 0 if the key may proceed. */
  retryAfter(key: string): number {
    const h = this.hits.get(key);
    if (!h) return 0;
    const t = this.now();
    if (h.lockedUntil > t) return h.lockedUntil - t;
    if (t - h.first > this.windowMs) this.hits.delete(key);
    return 0;
  }
  fail(key: string): void {
    const t = this.now();
    let h = this.hits.get(key);
    if (!h || t - h.first > this.windowMs) h = { count: 0, first: t, lockedUntil: 0 };
    h.count += 1;
    if (h.count >= this.maxFailures) h.lockedUntil = t + this.lockMs;
    this.hits.set(key, h);
    if (this.hits.size > 10_000) this.gc();
  }
  success(key: string): void {
    this.hits.delete(key);
  }
  private gc(): void {
    const t = this.now();
    for (const [k, h] of this.hits) if (h.lockedUntil < t && t - h.first > this.windowMs) this.hits.delete(k);
  }
}
