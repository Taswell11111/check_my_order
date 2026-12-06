import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { StoreIntegrationConfig } from '../config/storeConfig.ts';
import { RateLimiter } from './rateLimiter.ts';

export interface VerifiedCustomerSession {
  sessionId: string;
  orderNumber: string;
  scope: 'customer:order:read';
  expiresAtMs: number;
}

export interface CustomerOrderRequest extends Request {
  customerOrderSession?: VerifiedCustomerSession;
}

/**
 * Customer order-access session manager.
 * - Direct server-side verification compares submitted orderNumber + email against
 *   ParcelNinja `deliveryInfo.email` (no 6-digit OTP or verification links).
 * - Enforces rate limits per IP & normalized order+email target.
 * - Issues short-lived HMAC-signed sessions restricted strictly to ONE orderNumber.
 * - Validates session & orderNumber binding server-side on every request.
 */
export class CustomerOrderAccessService {
  private readonly signingSecret: string;
  private readonly config: StoreIntegrationConfig;
  private readonly revokedSessionIds = new Set<string>();
  private readonly sessionEmails = new Map<string, string>();

  public readonly lookupIpLimiter = new RateLimiter(10, 60_000); // 10 lookup requests/min per IP
  public readonly lookupTargetLimiter = new RateLimiter(5, 5 * 60_000); // 5 per 5 min per order+email

  constructor(config: StoreIntegrationConfig) {
    this.config = config;
    this.signingSecret =
      process.env.SESSION_SIGNING_SECRET?.trim() || crypto.randomBytes(32).toString('hex');
  }

  public issueOrderSession(
    orderNumber: string,
    verifiedEmail?: string
  ): {
    sessionToken: string;
    expiresAtIso: string;
    session: VerifiedCustomerSession;
  } {
    const expiresAtMs = Date.now() + this.config.orderSessionTtlMs;
    const sessionId = crypto.randomBytes(16).toString('hex');
    if (verifiedEmail) {
      this.sessionEmails.set(sessionId, verifiedEmail.trim().toLowerCase());
    }

    const payload: VerifiedCustomerSession = {
      sessionId,
      orderNumber,
      scope: 'customer:order:read',
      expiresAtMs,
    };

    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.signingSecret)
      .update(encoded)
      .digest('base64url');

    return {
      sessionToken: `${encoded}.${sig}`,
      expiresAtIso: new Date(expiresAtMs).toISOString(),
      session: payload,
    };
  }

  public getVerifiedEmail(sessionId: string): string | null {
    return this.sessionEmails.get(sessionId) || null;
  }

  public verifyOrderSessionToken(token: string): VerifiedCustomerSession | null {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;

    const expectedSig = crypto
      .createHmac('sha256', this.signingSecret)
      .update(encoded)
      .digest('base64url');

    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

    try {
      const payload = JSON.parse(
        Buffer.from(encoded, 'base64url').toString('utf8')
      ) as VerifiedCustomerSession;

      if (
        !payload.sessionId ||
        this.revokedSessionIds.has(payload.sessionId) ||
        payload.scope !== 'customer:order:read' ||
        !payload.orderNumber ||
        !payload.expiresAtMs ||
        Date.now() > payload.expiresAtMs
      ) {
        return null;
      }

      return payload;
    } catch {
      return null;
    }
  }

  public revokeSession(token: string): void {
    const session = this.verifyOrderSessionToken(token);
    if (session) {
      this.revokedSessionIds.add(session.sessionId);
      this.sessionEmails.delete(session.sessionId);
    }
  }

  public extractBearerToken(req: Request): string | null {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) return null;
    return header.slice('Bearer '.length).trim() || null;
  }

  public requireOrderSession = (
    req: CustomerOrderRequest,
    res: Response,
    next: NextFunction
  ): void => {
    res.setHeader('Cache-Control', 'no-store');
    const token = this.extractBearerToken(req);
    if (!token) {
      res.status(401).json({
        code: 'ORDER_SESSION_REQUIRED',
        error: 'Order verification is required before viewing order details.',
      });
      return;
    }

    const session = this.verifyOrderSessionToken(token);
    if (!session) {
      res.status(401).json({
        code: 'ORDER_SESSION_EXPIRED',
        error: 'Your order viewing session has expired. Please re-enter your order details.',
      });
      return;
    }

    if (req.params.orderNumber && req.params.orderNumber !== 'current') {
      const stripHash = (val: string) => val.trim().toUpperCase().replace(/^#/, '');
      const requestedBare = stripHash(decodeURIComponent(String(req.params.orderNumber)));
      const sessionBare = stripHash(session.orderNumber);
      const matchesDigitAlias = /^\d+$/.test(requestedBare) && sessionBare === `JA-${requestedBare}`;

      if (requestedBare !== sessionBare && !matchesDigitAlias) {
        res.status(403).json({
          code: 'ORDER_SCOPE_MISMATCH',
          error: 'Access denied: your verified session is restricted to a different order.',
        });
        return;
      }
    }

    req.customerOrderSession = session;
    next();
  };
}
