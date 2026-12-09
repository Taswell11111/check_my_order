import type { VerifiedCustomerSession } from '../middleware/customerAccess.ts';

export type CacheSourceKey =
  | 'orderSummary'
  | 'shopifyOrder'
  | 'shopifyContact'
  | 'parcelNinja'
  | 'returnGo'
  | 'warehouseNotices'
  | 'freshdeskNotices'
  | 'freshdeskSupportReply';

interface CachedSectionEntry<T> {
  orderNumber: string;
  source: CacheSourceKey;
  payload: T;
  cachedAtMs: number;
  freshUntilMs: number;
}

/**
 * Server-side short-TTL per-source cache with stale snapshot retention.
 * ALWAYS rechecks verified session ownership (session.orderNumber === orderNumber)
 * before reading or returning any cached record.
 */
export class OrderSectionCache {
  private readonly store = new Map<string, CachedSectionEntry<unknown>>();
  private readonly freshTtlMs: number;
  private readonly maxStaleMs: number;

  constructor(freshTtlMs: number, maxStaleMs = 15 * 60 * 1000) {
    this.freshTtlMs = freshTtlMs;
    this.maxStaleMs = maxStaleMs;
  }

  private buildKey(orderNumber: string, source: CacheSourceKey): string {
    return `${orderNumber.toUpperCase()}::${source}`;
  }

  private assertAuthorizedSession(
    session: VerifiedCustomerSession,
    requestedOrderNumber: string
  ): void {
    const stripHash = (v: string) => v.trim().toUpperCase().replace(/^#/, '');
    if (
      !session ||
      !session.sessionId ||
      session.scope !== 'customer:order:read' ||
      Date.now() > session.expiresAtMs ||
      stripHash(session.orderNumber) !== stripHash(requestedOrderNumber)
    ) {
      throw new Error('Unauthorized cache access: verified order session mismatch.');
    }
  }

  public set<T>(
    session: VerifiedCustomerSession,
    orderNumber: string,
    source: CacheSourceKey,
    payload: T
  ): void {
    this.assertAuthorizedSession(session, orderNumber);
    const now = Date.now();
    this.store.set(this.buildKey(orderNumber, source), {
      orderNumber: orderNumber.toUpperCase(),
      source,
      payload,
      cachedAtMs: now,
      freshUntilMs: now + this.freshTtlMs,
    });
  }

  public getFresh<T>(
    session: VerifiedCustomerSession,
    orderNumber: string,
    source: CacheSourceKey
  ): { payload: T; cachedAtIso: string } | null {
    this.assertAuthorizedSession(session, orderNumber);
    const entry = this.store.get(this.buildKey(orderNumber, source)) as
      | CachedSectionEntry<T>
      | undefined;
    if (!entry) return null;
    if (Date.now() > entry.freshUntilMs) return null;
    return {
      payload: structuredClone(entry.payload),
      cachedAtIso: new Date(entry.cachedAtMs).toISOString(),
    };
  }

  public getStaleFallback<T>(
    session: VerifiedCustomerSession,
    orderNumber: string,
    source: CacheSourceKey
  ): { payload: T; cachedAtIso: string } | null {
    this.assertAuthorizedSession(session, orderNumber);
    const entry = this.store.get(this.buildKey(orderNumber, source)) as
      | CachedSectionEntry<T>
      | undefined;
    if (!entry) return null;
    if (Date.now() - entry.cachedAtMs > this.maxStaleMs) {
      this.store.delete(this.buildKey(orderNumber, source));
      return null;
    }
    return {
      payload: structuredClone(entry.payload),
      cachedAtIso: new Date(entry.cachedAtMs).toISOString(),
    };
  }
}
