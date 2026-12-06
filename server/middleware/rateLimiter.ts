interface BucketRecord {
  count: number;
  resetAtMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * In-memory sliding/fixed-window rate limiter.
 * Protects lookup requests, verification attempts, and outbound email sends
 * against automated guessing and enumeration.
 * Note: For multi-instance Cloud Run scaling, replace backing store with Redis/Memorystore.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, BucketRecord>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(maxRequests: number, windowMs: number) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  public consume(key: string): RateLimitResult {
    const now = Date.now();
    const existing = this.buckets.get(key);

    if (!existing || now >= existing.resetAtMs) {
      this.buckets.set(key, { count: 1, resetAtMs: now + this.windowMs });
      return {
        allowed: true,
        remaining: Math.max(0, this.maxRequests - 1),
        retryAfterSeconds: Math.ceil(this.windowMs / 1000),
      };
    }

    if (existing.count >= this.maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAtMs - now) / 1000)),
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - existing.count),
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAtMs - now) / 1000)),
    };
  }

  public checkOnly(key: string): RateLimitResult {
    const now = Date.now();
    const existing = this.buckets.get(key);
    if (!existing || now >= existing.resetAtMs) {
      return {
        allowed: true,
        remaining: this.maxRequests,
        retryAfterSeconds: Math.ceil(this.windowMs / 1000),
      };
    }
    const allowed = existing.count < this.maxRequests;
    return {
      allowed,
      remaining: Math.max(0, this.maxRequests - existing.count),
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAtMs - now) / 1000)),
    };
  }
}
