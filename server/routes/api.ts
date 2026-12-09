import express, { type Request, type Response, type Router } from 'express';
import type {
  CustomerParcelNinjaSectionDTO,
  CustomerPortalReadinessReport,
  ReadinessCheckItem,
  ViewOrderResponseDTO,
} from '../../src/types/portal.ts';
import { loadStoreConfig, type StoreIntegrationConfig } from '../config/storeConfig.ts';
import {
  CustomerOrderAccessService,
  type CustomerOrderRequest,
} from '../middleware/customerAccess.ts';
import {
  LiveFreshdeskNoticeProvider,
  type FreshdeskNoticeProvider,
} from '../services/freshdeskNoticeProvider.ts';
import {
  GoogleSheetsNoticeProvider,
  type WarehouseNoticeProvider,
} from '../services/googleSheetsNoticeProvider.ts';
import {
  OrderAggregationService,
  type SimulatedSourceOutage,
} from '../services/orderAggregator.ts';
import {
  MockOrderSummaryProvider,
  type CustomerOrderProvider,
} from '../services/orderProvider.ts';
import {
  LiveParcelNinjaProvider,
  MockParcelNinjaProvider,
  type ParcelNinjaProvider,
} from '../services/parcelNinjaProvider.ts';
import {
  LiveReturnGoProvider,
  MockReturnGoProvider,
  type ReturnGoProvider,
} from '../services/returnGoProvider.ts';
import { OrderSectionCache } from '../services/sectionCache.ts';
import { SecretManagerService } from '../services/secretManager.ts';
import {
  LiveShopifyMcpProvider,
  normalizeShopifyOrderName,
  type ShopifyMcpOrderProvider,
} from '../services/shopifyMcpProvider.ts';

const GENERIC_VERIFICATION_ERROR =
  'We couldn’t verify those details. Check the order number and checkout email.';

const GENERIC_TEMPORARY_ERROR =
  'We couldn’t verify your order right now. Please try again shortly or contact support.';

const VALID_SIMULATED_OUTAGES = new Set<SimulatedSourceOutage>([
  'orderSummary',
  'parcelninja',
  'returngo',
  'warehouseNotices',
  'freshdesk',
]);

function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

const VERIFICATION_FLOOR_MS_DEFAULT = 1200;

function verificationFloorMs(): number {
  const rawStr = process.env.VERIFICATION_FLOOR_MS?.trim();
  if (!rawStr) {
    return VERIFICATION_FLOOR_MS_DEFAULT;
  }
  const raw = Number(rawStr);
  return Number.isFinite(raw) && raw >= 0 ? raw : VERIFICATION_FLOOR_MS_DEFAULT;
}

/**
 * Pads failed lookups to a fixed latency floor so that response time does not
 * reveal whether an order number exists upstream. Mitigation, not a cure:
 * the floor must sit above p99 of the real verification path.
 */
async function enforceVerificationFloor(startedAt: number): Promise<void> {
  const jitter = Math.floor(Math.random() * 150);
  const remaining = verificationFloorMs() + jitter - (Date.now() - startedAt);
  if (remaining > 0) {
    await new Promise((resolve) => setTimeout(resolve, remaining));
  }
}

export interface PortalServices {
  config: StoreIntegrationConfig;
  secretManager: SecretManagerService;
  orderProvider: CustomerOrderProvider;
  shopifyMcpProvider: ShopifyMcpOrderProvider;
  parcelNinjaProvider: ParcelNinjaProvider;
  returnGoProvider: ReturnGoProvider;
  warehouseNoticeProvider: WarehouseNoticeProvider;
  freshdeskNoticeProvider: FreshdeskNoticeProvider;
  sectionCache: OrderSectionCache;
  aggregator: OrderAggregationService;
  customerAccess: CustomerOrderAccessService;
}

export function createPortalServices(
  overrideConfig?: Partial<StoreIntegrationConfig> & {
    shopifyMcpProvider?: ShopifyMcpOrderProvider;
    warehouseNoticeProvider?: WarehouseNoticeProvider;
    parcelNinjaProvider?: ParcelNinjaProvider;
    returnGoProvider?: ReturnGoProvider;
    freshdeskNoticeProvider?: FreshdeskNoticeProvider;
  }
): PortalServices {
  const baseConfig = loadStoreConfig();
  const {
    shopifyMcpProvider: customShopifyMcpProvider,
    warehouseNoticeProvider: customWarehouseProvider,
    parcelNinjaProvider: customPnProvider,
    returnGoProvider: customRgProvider,
    freshdeskNoticeProvider: customFreshdeskProvider,
    ...configOverrides
  } = overrideConfig || {};

  const config: StoreIntegrationConfig = { ...baseConfig, ...configOverrides };
  const secretManager = new SecretManagerService(config);
  const customerAccess = new CustomerOrderAccessService(config);

  const isReturnGoMock = config.returnGoRequestedMode !== 'live';
  const isParcelNinjaMock = config.parcelNinjaRequestedMode !== 'live';

  const orderProvider: CustomerOrderProvider = new MockOrderSummaryProvider();

  const shopifyMcpProvider: ShopifyMcpOrderProvider =
    customShopifyMcpProvider || new LiveShopifyMcpProvider(config, secretManager);

  const parcelNinjaProvider: ParcelNinjaProvider =
    customPnProvider ||
    (isParcelNinjaMock
      ? new MockParcelNinjaProvider()
      : new LiveParcelNinjaProvider(config, secretManager));

  const returnGoProvider: ReturnGoProvider =
    customRgProvider ||
    (isReturnGoMock
      ? new MockReturnGoProvider()
      : new LiveReturnGoProvider(config, secretManager));

  const warehouseNoticeProvider: WarehouseNoticeProvider =
    customWarehouseProvider || new GoogleSheetsNoticeProvider(config);

  const freshdeskNoticeProvider: FreshdeskNoticeProvider =
    customFreshdeskProvider || new LiveFreshdeskNoticeProvider(config, secretManager);

  const sectionCache = new OrderSectionCache(config.sectionCacheTtlMs);
  const aggregator = new OrderAggregationService({
    config,
    orderProvider,
    shopifyMcpProvider,
    parcelNinjaProvider,
    returnGoProvider,
    warehouseNoticeProvider,
    freshdeskNoticeProvider,
    cache: sectionCache,
    getVerifiedEmail: (sessionId) => customerAccess.getVerifiedEmail(sessionId),
  });

  return {
    config,
    secretManager,
    orderProvider,
    shopifyMcpProvider,
    parcelNinjaProvider,
    returnGoProvider,
    warehouseNoticeProvider,
    freshdeskNoticeProvider,
    sectionCache,
    aggregator,
    customerAccess,
  };
}

export function createApiRouter(services: PortalServices): Router {
  const router = express.Router();
  const {
    config,
    secretManager,
    orderProvider,
    shopifyMcpProvider,
    parcelNinjaProvider,
    warehouseNoticeProvider,
    aggregator,
    customerAccess,
  } = services;

  const isDemoMode =
    config.parcelNinjaRequestedMode !== 'live' && config.returnGoRequestedMode !== 'live';

  router.get('/health', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      brand: config.brandName,
      storefrontDomain: config.storefrontDomain,
      mode: config.parcelNinjaRequestedMode,
    });
  });

  router.post('/warehouse-sheets/sync', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const authHeader = req.headers.authorization;
    const match = typeof authHeader === 'string' ? authHeader.match(/^Bearer\s+(.+)$/i) : null;
    const oauthToken = match?.[1]?.trim() || '';

    if (!oauthToken || oauthToken.length > 4096) {
      res.status(401).json({
        ok: false,
        error: 'Missing or invalid Google OAuth Bearer token.',
      });
      return;
    }

    if (typeof warehouseNoticeProvider.syncWithOAuthToken !== 'function') {
      res.status(501).json({
        ok: false,
        error: 'Warehouse sheet OAuth sync is not supported by the active provider.',
      });
      return;
    }

    const result = await warehouseNoticeProvider.syncWithOAuthToken(oauthToken);
    if (!result.ok) {
      res.status(result.status).json({
        ok: false,
        error: result.error,
      });
      return;
    }

    res.status(200).json(result);
  });

  router.post('/warehouse-sheets/clear', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    warehouseNoticeProvider.clearSyncedCache?.();
    res.status(200).json({ ok: true });
  });

  /**
   * Direct customer order verification (no 6-digit OTP or verification links).
   * Compares normalized orderNumber + case-insensitive checkout email against
   * direct ParcelNinja outbound `deliveryInfo.email` across ALL shipments for the order.
   */
  router.post('/orders/view', async (req: Request, res: Response) => {
    const startedAt = Date.now();
    res.setHeader('Cache-Control', 'no-store');

    const clientIp = getClientIp(req);
    const ipLimit = customerAccess.lookupIpLimiter.consume(`lookup-ip:${clientIp}`);
    if (!ipLimit.allowed) {
      res.setHeader('Retry-After', String(ipLimit.retryAfterSeconds));
      res.status(429).json({
        code: 'RATE_LIMITED',
        error: `Too many lookup requests. Please wait ${ipLimit.retryAfterSeconds} seconds before trying again.`,
      });
      return;
    }

    const orderNumber = typeof req.body?.orderNumber === 'string' ? req.body.orderNumber.trim() : '';
    const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';

    if (!orderNumber || !email || !email.includes('@')) {
      res.status(400).json({
        code: 'INVALID_INPUT',
        error: 'Enter both your order number and checkout email.',
      });
      return;
    }

    const normalizedOrderKey = orderNumber.toUpperCase().replace(/^#/, '');
    const targetKey = `lookup-target:${normalizedOrderKey}:${email.toLowerCase()}`;
    const targetLimit = customerAccess.lookupTargetLimiter.consume(targetKey);
    if (!targetLimit.allowed) {
      res.setHeader('Retry-After', String(targetLimit.retryAfterSeconds));
      res.status(429).json({
        code: 'RATE_LIMITED',
        error: `Too many requests for those details. Please wait ${targetLimit.retryAfterSeconds} seconds.`,
      });
      return;
    }

    let resolvedOrderNumber = '';
    let resolvedEmail = '';
    let resolvedSection: CustomerParcelNinjaSectionDTO | undefined;

    const verification = await parcelNinjaProvider.verifyAndGetShipmentsForOrder(
      orderNumber,
      email
    );

    if (verification.ok) {
      resolvedOrderNumber = verification.orderNumber;
      resolvedEmail = verification.verifiedEmail;
      resolvedSection = verification.section;
    } else {
      if (verification.reason === 'UPSTREAM_UNAVAILABLE') {
        res.status(503).json({
          code: 'LOOKUP_UNAVAILABLE',
          error: GENERIC_TEMPORARY_ERROR,
        });
        return;
      }

      const eligibleForShopifyFallback =
        (verification.reason === 'CHANNEL_ID_NOT_FOUND' ||
          verification.reason === 'VERIFICATION_ABSENT') &&
        config.enableShopifyVerificationFallback;

      if (!eligibleForShopifyFallback) {
        // NOT_MATCHED, EMAIL_CONFLICT, or fallback disabled -> same generic 401
        await enforceVerificationFloor(startedAt);
        res.status(401).json({
          code: 'VERIFICATION_FAILED',
          error: GENERIC_VERIFICATION_ERROR,
        });
        return;
      }

      const verifyKey = await secretManager.getShopifyMcpVerifyKey();
      if (
        !verifyKey ||
        typeof shopifyMcpProvider.verifyOrderEmailViaCandidate !== 'function'
      ) {
        // Verifier secret not accessible -> leave fallback disabled & fail closed
        await enforceVerificationFloor(startedAt);
        res.status(401).json({
          code: 'VERIFICATION_FAILED',
          error: GENERIC_VERIFICATION_ERROR,
        });
        return;
      }

      const shopifyVerify = await shopifyMcpProvider.verifyOrderEmailViaCandidate(
        orderNumber,
        email
      );

      if (!shopifyVerify.matched) {
        if (shopifyVerify.reason === 'NOT_MATCHED') {
          await enforceVerificationFloor(startedAt);
          res.status(401).json({
            code: 'VERIFICATION_FAILED',
            error: GENERIC_VERIFICATION_ERROR,
          });
          return;
        }

        // Tool error (VERIFICATION_UNAVAILABLE), HTTP/JSON-RPC error, timeout, or unexpected response
        res.status(503).json({
          code: 'LOOKUP_UNAVAILABLE',
          error: GENERIC_TEMPORARY_ERROR,
        });
        return;
      }

      resolvedOrderNumber = normalizeShopifyOrderName(orderNumber);
      resolvedEmail = email.trim().toLowerCase();
      if (verification.reason === 'CHANNEL_ID_NOT_FOUND') {
        resolvedSection = {
          meta: {
            sourceName: 'ParcelNinja',
            status: 'empty',
            lastUpdatedAt: new Date().toISOString(),
            servedFromCache: false,
            statusMessage: 'Tracking isn’t available yet.',
            demoMode: false,
          },
          channelIdNotFound: true,
          shipments: [],
        };
      }
    }

    const { sessionToken, expiresAtIso, session } = customerAccess.issueOrderSession(
      resolvedOrderNumber,
      resolvedEmail
    );

    const combinedOutcome = await aggregator.getCombinedVerifiedOrder(
      session,
      resolvedSection ? { preloadedParcelNinja: resolvedSection } : undefined
    );

    if (!combinedOutcome.ok) {
      res.status(combinedOutcome.status).json({
        code: combinedOutcome.code,
        error: combinedOutcome.error,
      });
      return;
    }

    const payload: ViewOrderResponseDTO = {
      authenticated: true,
      orderNumber: resolvedOrderNumber,
      expiresAtIso,
      sessionToken,
      order: combinedOutcome.order,
    };

    res.status(200).json(payload);
  });

  router.post('/orders/logout', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const token = customerAccess.extractBearerToken(req);
    if (token) {
      customerAccess.revokeSession(token);
    }
    res.json({ ok: true });
  });

  router.get(
    ['/orders/current', '/orders/:orderNumber'],
    customerAccess.requireOrderSession,
    async (req: CustomerOrderRequest, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const session = req.customerOrderSession!;
      const rawOutage =
        typeof req.query.simulateOutage === 'string'
          ? (req.query.simulateOutage.trim() as SimulatedSourceOutage)
          : undefined;
      const simulateFailure =
        rawOutage && VALID_SIMULATED_OUTAGES.has(rawOutage) ? rawOutage : undefined;

      const outcome = await aggregator.getCombinedVerifiedOrder(session, {
        simulateFailure,
      });
      if (!outcome.ok) {
        res.status(outcome.status).json({ code: outcome.code, error: outcome.error });
        return;
      }
      res.json(outcome.order);
    }
  );

  router.post(
    ['/orders/current/missing-item-check', '/orders/:orderNumber/missing-item-check'],
    customerAccess.requireOrderSession,
    async (req: CustomerOrderRequest, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const session = req.customerOrderSession!;
      const sku = typeof req.body?.sku === 'string' ? req.body.sku.trim() : '';
      const itemTitle =
        typeof req.body?.itemTitle === 'string' ? req.body.itemTitle.trim() : undefined;

      if (!sku) {
        res.status(400).json({
          code: 'INVALID_SKU',
          error: 'Please select the item that is missing.',
        });
        return;
      }

      const outcome = await aggregator.checkMissingItemForVerifiedOrder(session, {
        sku,
        itemTitle,
      });
      if (!outcome.ok) {
        res.status(outcome.status).json({ code: outcome.code, error: outcome.error });
        return;
      }
      res.json(outcome.result);
    }
  );

  router.get('/demo/scenarios', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (config.parcelNinjaRequestedMode === 'live') {
      res.json({ demoMode: false, scenarios: [] });
      return;
    }
    res.json({
      demoMode: true,
      scenarios: orderProvider.listDemoScenarios(),
    });
  });

  router.get('/readiness', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const [gsmStatus, sheetsAccessible] = await Promise.all([
      secretManager.getStatus(),
      warehouseNoticeProvider.isAccessLikelyConfigured(),
    ]);

    const checks: ReadinessCheckItem[] = [
      {
        id: 'customer-verification',
        category: 'verification',
        label: 'Direct order number + ParcelNinja deliveryInfo.email verification',
        status: gsmStatus.parcelNinjaSecretReady ? 'configured' : 'simulated',
        detail: gsmStatus.parcelNinjaSecretReady
          ? 'Compares order number (channelId) and normalized checkout email against direct ParcelNinja GET /outbounds/{id} deliveryInfo.email on the server.'
          : 'Demo verification active until ParcelNinja credentials are configured.',
        requiredForLive: true,
      },
      {
        id: 'rate-limiting',
        category: 'rate_limiting',
        label: 'Lookup rate limits & Cache-Control: no-store',
        status: 'configured',
        detail:
          'Rate limits active on lookups per IP and order+email target; move backing store to Redis/Memorystore for multi-instance Cloud Run before go-live.',
        requiredForLive: true,
      },
      {
        id: 'parcelninja-readonly',
        category: 'parcelninja',
        label: `ParcelNinja Jeep Apparel (${config.parcelNinjaBaseUrl})`,
        status: gsmStatus.parcelNinjaSecretReady ? 'configured' : 'missing',
        detail: gsmStatus.parcelNinjaSecretReady
          ? 'ParcelNinja Jeep Apparel credentials configured server-side.'
          : 'Requires JEEP_APPAREL_WAREHOUSE_STORE_ID, JEEP_APPAREL_WAREHOUSE_API_USERNAME, and JEEP_APPAREL_WAREHOUSE_API_PASSWORD.',
        requiredForLive: true,
      },
      {
        id: 'tracking-links',
        category: 'parcelninja',
        label: 'Approved HTTPS tracking hosts (TRACKING_HOSTS)',
        status: config.allowedTrackingHosts.length > 0 ? 'configured' : 'missing',
        detail:
          config.allowedTrackingHosts.length > 0
            ? `${config.allowedTrackingHosts.length} approved tracking host(s) configured.`
            : 'TRACKING_HOSTS is empty; tracking numbers are shown as plain text without clickable external tracking URLs.',
        requiredForLive: false,
      },
      {
        id: 'returngo-readonly',
        category: 'returngo',
        label: `ReturnGO Jeep Apparel (${config.returnGoBaseUrl})`,
        status: gsmStatus.returnGoSecretReady && config.returnGoShopName ? 'configured' : 'missing',
        detail:
          gsmStatus.returnGoSecretReady && config.returnGoShopName
            ? 'ReturnGO API key and RETURNGO_SHOP_NAME configured (live cursor lookup).'
            : 'Requires RETURNGO_API_KEY and RETURNGO_SHOP_NAME environment variables.',
        requiredForLive: true,
      },
      {
        id: 'warehouse-sheets-notices',
        category: 'warehouse_notices',
        label: 'Restricted Google Sheet (Hold/Missing/Investigation & UNFULFILLED tabs)',
        status: sheetsAccessible ? 'configured' : 'missing',
        detail: sheetsAccessible
          ? `Read-only Sheets API access verified for spreadsheet ${config.warehouseSheetId} ('Hold/Missing/Investigation'!A:J and 'UNFULFILLED'!A:G).`
          : `Runtime identity does not currently have spreadsheets.readonly Viewer access to sheet ${config.warehouseSheetId} (requires ${config.portalServiceAccountEmail} runtime).`,
        requiredForLive: true,
      },
      {
        id: 'freshdesk-cs-support',
        category: 'freshdesk',
        label: `Freshdesk support link lookup (Group ${config.freshdeskJeepGroupId} / ${config.freshdeskCsGroupId})`,
        status: gsmStatus.freshdeskSecretReady ? 'configured' : 'missing',
        detail: gsmStatus.freshdeskSecretReady
          ? `Configured for ${config.freshdeskDomain} support email/ticket lookup.`
          : 'Optional: FRESHDESK_API_KEY not configured.',
        requiredForLive: false,
      },
      {
        id: 'shopify-mcp-readonly',
        category: 'shopify',
        label: `Shopify MCP read-only order lookup (${config.shopifyMcpUrl})`,
        status: gsmStatus.shopifyMcpSecretReady ? 'configured' : 'missing',
        detail: gsmStatus.shopifyMcpSecretReady
          ? 'JEEP_SHOPIFY_MCP_KEY configured server-side.'
          : 'Optional: JEEP_SHOPIFY_MCP_KEY not configured.',
        requiredForLive: false,
      },
      {
        id: 'shopify-verification-fallback',
        category: 'shopify',
        label: 'Shopify verification fallback (Phase 1 Preview)',
        status:
          config.enableShopifyVerificationFallback && gsmStatus.shopifyMcpVerifySecretReady
            ? 'configured'
            : 'missing',
        detail: !config.enableShopifyVerificationFallback
          ? gsmStatus.shopifyMcpVerifySecretReady
            ? 'Disabled (ENABLE_SHOPIFY_VERIFICATION_FALLBACK is false; JEEP_SHOPIFY_MCP_VERIFY_KEY is present).'
            : 'Disabled (ENABLE_SHOPIFY_VERIFICATION_FALLBACK is false; JEEP_SHOPIFY_MCP_VERIFY_KEY is not set in runtime).'
          : gsmStatus.shopifyMcpVerifySecretReady
            ? 'Enabled server-side with JEEP_SHOPIFY_MCP_VERIFY_KEY configured.'
            : 'Blocker: ENABLE_SHOPIFY_VERIFICATION_FALLBACK is true, but JEEP_SHOPIFY_MCP_VERIFY_KEY is unavailable.',
        requiredForLive: false,
      },
      {
        id: 'shopify-order-contact',
        category: 'shopify',
        label: 'Staged Shopify order contact lookup (get_order_contact)',
        status:
          config.shopifyMcpContactUrl && gsmStatus.shopifyMcpContactSecretReady
            ? 'configured'
            : 'missing',
        detail:
          config.shopifyMcpContactUrl && gsmStatus.shopifyMcpContactSecretReady
            ? 'JEEP_SHOPIFY_MCP_CONTACT_URL and JEEP_SHOPIFY_MCP_CONTACT_KEY configured server-side.'
            : !config.shopifyMcpContactUrl && !gsmStatus.shopifyMcpContactSecretReady
              ? 'Missing server-side Preview configuration: set JEEP_SHOPIFY_MCP_CONTACT_URL and JEEP_SHOPIFY_MCP_CONTACT_KEY.'
              : !config.shopifyMcpContactUrl
                ? 'Missing server-side Preview configuration: set JEEP_SHOPIFY_MCP_CONTACT_URL.'
                : 'Missing server-side Preview configuration: set JEEP_SHOPIFY_MCP_CONTACT_KEY.',
        requiredForLive: false,
      },
    ];

    const missingSummary = checks
      .filter((item) => item.requiredForLive && item.status !== 'configured')
      .map((item) => `${item.label}: ${item.detail}`);

    const publicSupportEmail = await services.freshdeskNoticeProvider.resolvePublicSupportEmail();
    const supportMailtoHref = `mailto:${publicSupportEmail || ''}?subject=${encodeURIComponent(
      'Jeep Apparel Order Support'
    )}`;

    let liveProbe: CustomerPortalReadinessReport['liveProbe'];
    if (req.query.probe === '1') {
      const [pnProbe, rgProbe, shopifyProbe] = await Promise.all([
        'probeConnectivity' in services.parcelNinjaProvider &&
        typeof services.parcelNinjaProvider.probeConnectivity === 'function'
          ? services.parcelNinjaProvider.probeConnectivity()
          : Promise.resolve(undefined),
        'probeConnectivity' in services.returnGoProvider &&
        typeof services.returnGoProvider.probeConnectivity === 'function'
          ? services.returnGoProvider.probeConnectivity()
          : Promise.resolve(undefined),
        'probeConnectivity' in services.shopifyMcpProvider &&
        typeof services.shopifyMcpProvider.probeConnectivity === 'function'
          ? services.shopifyMcpProvider.probeConnectivity('J23623')
          : Promise.resolve(undefined),
      ]);
      liveProbe = {
        parcelNinja: pnProbe,
        returnGo: rgProbe,
        shopifyMcp: shopifyProbe,
      };
    }

    const report: CustomerPortalReadinessReport = {
      brand: config.brandName,
      storefrontDomain: config.storefrontDomain,
      overallMode: isDemoMode
        ? 'mock'
        : missingSummary.length === 0
          ? 'live'
          : 'live_blocked',
      liveCustomerAccessEnabled: config.parcelNinjaRequestedMode === 'live',
      integrationModes: {
        returnGo: config.returnGoRequestedMode,
        parcelNinja: config.parcelNinjaRequestedMode,
        warehouseNotices: sheetsAccessible ? 'configured' : 'unconfigured',
        freshdeskNotices: gsmStatus.freshdeskSecretReady ? 'live' : 'unconfigured',
      },
      gcpProjectId: config.gcpProjectId,
      gcpProjectNumber: config.gcpProjectNumber,
      warehouseSheetId: config.warehouseSheetId,
      supportMailtoHref,
      checks,
      missingSummary,
      ...(liveProbe ? { liveProbe } : {}),
    };

    res.json(report);
  });

  return router;
}
