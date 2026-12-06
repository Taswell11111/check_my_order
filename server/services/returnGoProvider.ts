import type {
  CustomerReturnDTO,
  CustomerReturnGoSectionDTO,
} from '../../src/types/portal.ts';
import type { StoreIntegrationConfig } from '../config/storeConfig.ts';
import type { SecretManagerService } from './secretManager.ts';

export interface ReturnGoProvider {
  readonly mode: 'mock' | 'live';
  getReturnsForVerifiedOrder(verifiedOrderNumber: string): Promise<CustomerReturnGoSectionDTO>;
}

interface MockReturnInternalRecord {
  orderNumber: string;
  /** Internal operational fields explicitly excluded from CustomerReturnDTO */
  internalComments: string[];
  triggeredByAgent: string;
  inboundWarehouseRef: string;
  customerReturn: CustomerReturnDTO;
}

const MOCK_RETURNGO_RECORDS: MockReturnInternalRecord[] = [
  {
    orderNumber: '#JA-10371',
    internalComments: ['Internal QA: check zipper teeth before credit'],
    triggeredByAgent: 'warehouse_qa_user',
    inboundWarehouseRef: 'IB-99210',
    customerReturn: {
      rmaNumber: 'RMA-902414',
      returnStatus: 'Received',
      resolutionType: 'Refund to original payment method',
      customerResolutionSummary:
        'Return parcel received at warehouse; quality inspection is in progress before refund approval.',
      refundNote:
        'An approved or received return does not confirm a completed refund or dispatched exchange.',
      trackingNumber: 'RET-JA-441092',
      createdAt: '2026-11-26T10:12:00Z',
      lastUpdatedAt: '2026-12-01T15:48:00Z',
      items: [
        {
          title: 'Jeep Expedition Fleece Half-Zip',
          sku: 'JP-FL-SND-M',
          quantity: 1,
          returnReason: 'Size too small',
        },
      ],
    },
  },
  {
    orderNumber: '#JA-10371',
    internalComments: ['Replacement sock pack dispatched from Bin C14'],
    triggeredByAgent: 'returns_desk',
    inboundWarehouseRef: 'IB-99288',
    customerReturn: {
      rmaNumber: 'RMA-902499',
      returnStatus: 'Done',
      resolutionType: 'Size exchange',
      customerResolutionSummary: 'Return handling marked Done (Size exchange).',
      refundNote:
        'An approved or received return does not confirm a completed refund or dispatched exchange.',
      trackingNumber: 'RET-JA-441205',
      createdAt: '2026-11-27T08:30:00Z',
      lastUpdatedAt: '2026-12-02T11:20:00Z',
      items: [
        {
          title: 'Jeep Trail Crew Socks (3-Pack)',
          sku: 'JP-SK-ERT-L',
          quantity: 1,
          returnReason: 'Requested alternative pack',
        },
      ],
    },
  },
];

export class MockReturnGoProvider implements ReturnGoProvider {
  public readonly mode = 'mock' as const;

  public async getReturnsForVerifiedOrder(
    verifiedOrderNumber: string
  ): Promise<CustomerReturnGoSectionDTO> {
    const stripHash = (val: string) => val.trim().toUpperCase().replace(/^#/, '');
    const normalized = stripHash(verifiedOrderNumber);

    if (normalized === 'JA-10495') {
      throw new Error('Simulated ReturnGO upstream timeout');
    }

    const matching = MOCK_RETURNGO_RECORDS.filter(
      (r) => stripHash(r.orderNumber) === normalized
    );

    if (matching.length === 0) {
      return {
        meta: {
          sourceName: 'ReturnGO',
          status: 'empty',
          lastUpdatedAt: new Date().toISOString(),
          servedFromCache: false,
          statusMessage: 'No return found for this order.',
          demoMode: true,
        },
        returns: [],
      };
    }

    const latestUpdated =
      matching
        .map((m) => m.customerReturn.lastUpdatedAt)
        .sort()
        .at(-1) || null;

    return {
      meta: {
        sourceName: 'ReturnGO',
        status: 'available',
        lastUpdatedAt: latestUpdated,
        servedFromCache: false,
        statusMessage: 'Simulated ReturnGO RMA records (demo mode).',
        demoMode: true,
      },
      returns: matching.map((m) => structuredClone(m.customerReturn)),
    };
  }
}

type RawReturnGoItem = {
  fullName?: string;
  productName?: string;
  variantName?: string;
  productTitle?: string;
  title?: string;
  name?: string;
  sku?: string;
  quantity?: number;
  returnReason?: string;
  return_reason?: string;
  extendedReason?: string;
  resolutionName?: string;
  resolutionType?: string;
};

type RawReturnGoRma = {
  rmaId?: string | number;
  id?: string | number;
  order_name?: string;
  orderName?: string;
  status?: string;
  resolutionType?: string;
  resolution_type?: string;
  tracking_number?: string;
  trackingNumber?: string;
  createdAt?: string;
  created_at?: string;
  updatedAt?: string;
  updated_at?: string;
  events?: Array<{
    eventName?: string;
    eventDate?: string;
  }>;
  items?: RawReturnGoItem[];
};

type RawReturnGoDetail = {
  rmaSummary?: {
    rmaId?: string | number;
    status?: string;
    resolutionType?: string;
    resolutionName?: string;
  };
  shipments?: Array<{
    trackingNumber?: string;
    trackingNo?: string;
  }>;
  items?: RawReturnGoItem[];
  createdAt?: string;
  lastUpdated?: string;
  updatedAt?: string;
  // Note: comments and orderDetails (customer PII) are explicitly never mapped
};

/**
 * Read-only live ReturnGO provider scoped strictly to Jeep Apparel.
 * - Queries both plain and `#`-prefixed `order_name` variants with cursor pagination to completion.
 * - Enriches each matched RMA via `GET /rma/{rmaId}` for items, resolution, tracking, and timestamps.
 * - Normalizes & exact-matches `order_name`, deduplicates by `rmaId`, and never leaks internal notes.
 */
export class LiveReturnGoProvider implements ReturnGoProvider {
  public readonly mode = 'live' as const;
  private readonly config: StoreIntegrationConfig;
  private readonly secretManager: SecretManagerService;
  private cooldownUntilMs = 0;

  constructor(config: StoreIntegrationConfig, secretManager: SecretManagerService) {
    this.config = config;
    this.secretManager = secretManager;
  }

  private async fetchRmasForOrderVariant(
    orderVariant: string,
    apiKey: string,
    shopDomain: string
  ): Promise<RawReturnGoRma[]> {
    const baseUrl = this.config.returnGoBaseUrl.replace(/\/+$/, '');
    const results: RawReturnGoRma[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    const MAX_PAGES = 10;

    for (let page = 0; page < MAX_PAGES; page++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8_000);
      const params = new URLSearchParams({
        pagesize: '25',
        order_name: orderVariant,
      });
      if (cursor) {
        params.set('cursor', cursor);
      }

      const res = await fetch(`${baseUrl}/rmas?${params.toString()}`, {
        method: 'GET',
        headers: {
          'x-api-key': apiKey,
          'x-shop-name': shopDomain,
          accept: 'application/json',
        },
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (res.status === 429) {
        const retryAfter = Number(res.headers.get('retry-after') || '45');
        this.cooldownUntilMs = Date.now() + Math.max(15, retryAfter) * 1000;
        throw new Error('ReturnGO rate limit exceeded.');
      }

      if (!res.ok) {
        throw new Error(`ReturnGO returned HTTP ${res.status}.`);
      }

      const body = (await res.json()) as {
        rmas?: RawReturnGoRma[];
        next_cursor?: string | null;
        nextCursor?: string | null;
        cursor?: string | null;
      };

      const pageRmas = Array.isArray(body.rmas) ? body.rmas : [];
      results.push(...pageRmas);

      const nextCursor = body.next_cursor || body.nextCursor || body.cursor || null;
      if (!nextCursor || pageRmas.length === 0 || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return results;
  }

  private async fetchRmaDetail(
    rmaId: string,
    apiKey: string,
    shopDomain: string
  ): Promise<RawReturnGoDetail | null> {
    const baseUrl = this.config.returnGoBaseUrl.replace(/\/+$/, '');
    try {
      const res = await fetch(`${baseUrl}/rma/${encodeURIComponent(rmaId)}`, {
        method: 'GET',
        headers: {
          'x-api-key': apiKey,
          'x-shop-name': shopDomain,
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(6_000),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as RawReturnGoDetail & { rma?: RawReturnGoDetail };
      return body.rma || body;
    } catch {
      return null;
    }
  }

  public async getReturnsForVerifiedOrder(
    verifiedOrderNumber: string
  ): Promise<CustomerReturnGoSectionDTO> {
    if (this.config.returnGoRequestedMode !== 'live') {
      throw new Error('ReturnGO live mode is disabled.');
    }

    const shopDomain = this.config.returnGoShopName;
    if (!shopDomain) {
      throw new Error('ReturnGO requires configured RETURNGO_SHOP_NAME.');
    }

    if (Date.now() < this.cooldownUntilMs) {
      throw new Error('ReturnGO rate-limit cooldown active.');
    }

    const apiKey = await this.secretManager.getReturnGoApiKey();
    if (!apiKey) {
      throw new Error('ReturnGO API key not provisioned.');
    }

    const stripHash = (val: string) => val.trim().toUpperCase().replace(/^#/, '');
    const targetOrder = stripHash(verifiedOrderNumber);
    const variants = Array.from(new Set([targetOrder, `#${targetOrder}`]));

    const allFetched = (
      await Promise.all(
        variants.map((variant) => this.fetchRmasForOrderVariant(variant, apiKey, shopDomain))
      )
    ).flat();

    // Exact-match normalized order_name and deduplicate strictly by rmaId
    const byRmaId = new Map<string, RawReturnGoRma>();
    for (const rma of allFetched) {
      const rmaOrderName = rma.order_name || rma.orderName;
      if (typeof rmaOrderName !== 'string' || stripHash(rmaOrderName) !== targetOrder) {
        continue;
      }
      const rmaKey = String(rma.rmaId || rma.id || '').trim();
      if (!rmaKey) continue;
      if (!byRmaId.has(rmaKey)) {
        byRmaId.set(rmaKey, rma);
      }
    }

    const verifiedRmas = Array.from(byRmaId.values());

    if (verifiedRmas.length === 0) {
      return {
        meta: {
          sourceName: 'ReturnGO',
          status: 'empty',
          lastUpdatedAt: new Date().toISOString(),
          servedFromCache: false,
          statusMessage: 'No return found for this order.',
          demoMode: false,
        },
        returns: [],
      };
    }

    const enriched = await Promise.all(
      verifiedRmas.map(async (rma) => {
        const rmaId = String(rma.rmaId || rma.id || 'RMA').trim();
        const detail = await this.fetchRmaDetail(rmaId, apiKey, shopDomain);
        return { rma, rmaId, detail };
      })
    );

    const mapped: CustomerReturnDTO[] = enriched.map(({ rma, rmaId, detail }) => {
      const rawItems =
        detail && Array.isArray(detail.items) && detail.items.length > 0
          ? detail.items
          : rma.items || [];

      const status = detail?.rmaSummary?.status || rma.status || 'Unknown';
      const firstResolution = rawItems.find(
        (i) => i.resolutionName || i.resolutionType
      );
      const resolution =
        firstResolution?.resolutionName ||
        firstResolution?.resolutionType ||
        detail?.rmaSummary?.resolutionName ||
        detail?.rmaSummary?.resolutionType ||
        rma.resolutionType ||
        rma.resolution_type ||
        'Return request';

      const eventDates = (rma.events || [])
        .map((e) => (e.eventDate ? String(e.eventDate) : ''))
        .filter(Boolean)
        .sort();
      const earliestEventDate = eventDates[0] || null;
      const latestEventDate = eventDates[eventDates.length - 1] || null;

      const createdAt =
        detail?.createdAt ||
        rma.createdAt ||
        rma.created_at ||
        earliestEventDate ||
        new Date().toISOString();
      const lastUpdatedAt =
        detail?.lastUpdated ||
        detail?.updatedAt ||
        rma.updatedAt ||
        rma.updated_at ||
        latestEventDate ||
        createdAt;

      const detailTracking =
        detail?.shipments?.find((s) => s.trackingNumber || s.trackingNo)?.trackingNumber ||
        detail?.shipments?.find((s) => s.trackingNo)?.trackingNo ||
        null;

      return {
        rmaNumber: rmaId,
        returnStatus: status,
        resolutionType: resolution,
        customerResolutionSummary: `${resolution} — verified RMA stage: ${status}.`,
        refundNote:
          'An approved or received return is not a paid refund or dispatched exchange.',
        trackingNumber: detailTracking || rma.tracking_number || rma.trackingNumber || null,
        createdAt,
        lastUpdatedAt,
        items: rawItems.map((item) => {
          const baseName =
            item.fullName ||
            item.productName ||
            item.productTitle ||
            item.title ||
            item.name ||
            'Returned item';
          const title =
            item.variantName && !baseName.includes(item.variantName)
              ? `${baseName} (${item.variantName})`
              : baseName;
          return {
            title,
            sku: item.sku || 'N/A',
            quantity: item.quantity ?? 1,
            returnReason:
              item.returnReason || item.return_reason || item.extendedReason || 'Not specified',
          };
        }),
      };
    });

    return {
      meta: {
        sourceName: 'ReturnGO',
        status: 'available',
        lastUpdatedAt: mapped.map((m) => m.lastUpdatedAt).sort().at(-1) || null,
        servedFromCache: false,
        statusMessage: null,
        demoMode: false,
      },
      returns: mapped,
    };
  }

  public async probeConnectivity(): Promise<Record<string, unknown>> {
    if (this.config.returnGoRequestedMode !== 'live') {
      return { ok: false, reason: 'mock_mode' };
    }
    const shopDomain = this.config.returnGoShopName;
    const apiKey = await this.secretManager.getReturnGoApiKey();
    if (!shopDomain || !apiKey) {
      return { ok: false, reason: 'missing_credentials' };
    }
    const baseUrl = this.config.returnGoBaseUrl.replace(/\/+$/, '');
    try {
      const res = await fetch(`${baseUrl}/rmas?pagesize=5`, {
        method: 'GET',
        headers: {
          'x-api-key': apiKey,
          'x-shop-name': shopDomain,
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) {
        return { ok: false, httpStatus: res.status };
      }
      const body = (await res.json()) as Record<string, unknown>;
      const rmas = Array.isArray(body.rmas) ? (body.rmas as Array<Record<string, unknown>>) : [];
      const firstRma = rmas[0] || null;
      const firstItems =
        firstRma && Array.isArray(firstRma.items)
          ? (firstRma.items as Array<Record<string, unknown>>)
          : [];
      const firstItem = firstItems[0] || null;

      const firstEvents =
        firstRma && Array.isArray(firstRma.events)
          ? (firstRma.events as Array<Record<string, unknown>>)
          : [];
      const firstEvent = firstEvents[0] || null;

      const firstRmaId = firstRma ? String(firstRma.rmaId || firstRma.id || '').trim() : '';
      let rmaSinglePathProbe: Record<string, unknown> | null = null;
      if (firstRmaId) {
        try {
          const r1 = await fetch(`${baseUrl}/rma/${encodeURIComponent(firstRmaId)}`, {
            method: 'GET',
            headers: {
              'x-api-key': apiKey,
              'x-shop-name': shopDomain,
              accept: 'application/json',
            },
            signal: AbortSignal.timeout(6_000),
          });
          if (r1.ok) {
            const j1 = (await r1.json()) as Record<string, unknown>;
            const inner = (j1.rma as Record<string, unknown>) || j1;
            const innerItems = Array.isArray(inner.items) ? (inner.items as Array<Record<string, unknown>>) : [];
            rmaSinglePathProbe = {
              status: r1.status,
              topKeys: Object.keys(j1),
              innerKeys: Object.keys(inner),
              itemCount: innerItems.length,
              firstItemKeys: innerItems[0] ? Object.keys(innerItems[0]) : [],
            };
          } else {
            rmaSinglePathProbe = { status: r1.status };
          }
        } catch (e) {
          rmaSinglePathProbe = { error: e instanceof Error ? e.message : 'err' };
        }
      }

      return {
        ok: true,
        httpStatus: res.status,
        responseKeys: Object.keys(body),
        sampleCount: rmas.length,
        firstRmaKeys: firstRma ? Object.keys(firstRma) : [],
        eventCount: firstEvents.length,
        firstEventKeys: firstEvent ? Object.keys(firstEvent) : [],
        firstItemKeys: firstItem ? Object.keys(firstItem) : [],
        hasRmaId: Boolean(firstRma && (firstRma.rmaId || firstRma.id)),
        hasOrderName: Boolean(firstRma && (firstRma.order_name || firstRma.orderName)),
        hasStatus: Boolean(firstRma && firstRma.status),
        hasResolution: Boolean(firstRma && (firstRma.resolutionType || firstRma.resolution_type)),
        hasItemTitle: Boolean(
          firstItem && (firstItem.productTitle || firstItem.title || firstItem.name)
        ),
        rmaSinglePathProbe,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'ReturnGO probe failed',
      };
    }
  }
}
