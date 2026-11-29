/**
 * A fixed one-minute window per key and bucket, in memory. The backend runs as
 * one process, so this is exact; with more than one it would be per process,
 * which still stops a runaway loop.
 */
export const RATE_LIMITS = {
  /** Every call. */
  default: 300,
  /** Calls that move money: orders, topups. */
  write: 60,
  /** Calls that ask a supplier live: data usage, topup packages. */
  supplier: 30,
} as const;

export type RateBucket = keyof typeof RATE_LIMITS;

export class PartnerApiRateLimiter {
  private readonly windows = new Map<
    string,
    { start: number; count: number }
  >();

  constructor(private readonly windowMs = 60_000) {}

  hit(
    keyId: number,
    bucket: RateBucket,
    now = Date.now(),
  ): { allowed: boolean; limit: number; remaining: number; resetSec: number } {
    const limit = RATE_LIMITS[bucket];
    const id = `${keyId}:${bucket}`;
    let w = this.windows.get(id);
    if (!w || now - w.start >= this.windowMs) {
      w = { start: now, count: 0 };
      this.windows.set(id, w);
      this.sweep(now);
    }
    const resetSec = Math.max(
      1,
      Math.ceil((w.start + this.windowMs - now) / 1000),
    );
    if (w.count >= limit) {
      return { allowed: false, limit, remaining: 0, resetSec };
    }
    w.count++;
    return { allowed: true, limit, remaining: limit - w.count, resetSec };
  }

  private sweep(now: number) {
    if (this.windows.size < 5000) return;
    for (const [id, w] of this.windows) {
      if (now - w.start >= this.windowMs) this.windows.delete(id);
    }
  }
}
