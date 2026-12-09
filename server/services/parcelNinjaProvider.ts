import type {
  CustomerParcelNinjaSectionDTO,
  CustomerShipmentDTO,
  CustomerShipmentEventDTO,
} from '../../src/types/portal.ts';
import type { StoreIntegrationConfig } from '../config/storeConfig.ts';
import type { SecretManagerService } from './secretManager.ts';

export type OrderVerificationOutcome =
  | {
      ok: true;
      orderNumber: string;
      verifiedEmail: string;
      section: CustomerParcelNinjaSectionDTO;
    }
  | {
      ok: false;
      reason:
        | 'NOT_MATCHED'
        | 'CHANNEL_ID_NOT_FOUND'
        | 'VERIFICATION_ABSENT'
        | 'EMAIL_CONFLICT'
        | 'UPSTREAM_UNAVAILABLE';
    };

export interface ParcelNinjaProvider {
  readonly mode: 'mock' | 'live';
  verifyAndGetShipmentsForOrder(
    rawOrderNumber: string,
    rawEmail: string
  ): Promise<OrderVerificationOutcome>;
  getShipmentsForVerifiedOrder(
    verifiedOrderNumber: string
  ): Promise<CustomerParcelNinjaSectionDTO>;
}

interface MockParcelNinjaInternalRecord {
  orderNumber: string;
  checkoutEmail: string;
  customerName?: string;
  contactNumber?: string;
  /** Operational/sensitive fields stripped before returning to browser */
  internalStoreUuid: string;
  warehouseCostZar: number;
  internalPickNotes: string;
  shipment: CustomerShipmentDTO;
}

const MOCK_PARCELNINJA_SHIPMENTS: MockParcelNinjaInternalRecord[] = [
  {
    orderNumber: '#JA-10482',
    checkoutEmail: 'thabo.mokoena@example.co.za',
    internalStoreUuid: 'server-only-store-ref',
    warehouseCostZar: 68.5,
    internalPickNotes: 'Split order: Cap packed in Parcel 1; Jacket in Parcel 2',
    shipment: {
      shipmentReference: 'SHP-JA-884210',
      warehouseStage: 'Delivered',
      shipmentStatus: 'DELIVERED',
      courierName: 'The Courier Guy',
      trackingNumber: 'WAY-JA-884210',
      trackingUrl: null,
      deliveryEstimate: null,
      lastUpdatedAt: '2026-12-01T10:15:00Z',
      items: [
        {
          title: 'Jeep Overland Ripstop Cap',
          sku: 'JP-CAP-CHR-OS',
          shortSku: 'CHR-OS',
          quantity: 1,
        },
      ],
      events: [
        {
          id: 'evt-884210-3',
          timestamp: '2026-12-01T10:15:00Z',
          statusLabel: 'Delivered to recipient',
          location: 'Cape Town',
        },
        {
          id: 'evt-884210-2',
          timestamp: '2026-11-29T16:40:00Z',
          statusLabel: 'Dispatched with courier',
          location: 'Johannesburg Hub',
        },
        {
          id: 'evt-884210-1',
          timestamp: '2026-11-28T09:10:00Z',
          statusLabel: 'Ready to be picked',
          location: 'Johannesburg Warehouse',
        },
      ],
    },
  },
  {
    orderNumber: '#JA-10482',
    checkoutEmail: 'thabo.mokoena@example.co.za',
    internalStoreUuid: 'server-only-store-ref',
    warehouseCostZar: 92.0,
    internalPickNotes: 'Second parcel containing Field Jacket',
    shipment: {
      shipmentReference: 'SHP-JA-884501',
      warehouseStage: 'Dispatched with courier',
      shipmentStatus: 'IN_TRANSIT',
      courierName: 'The Courier Guy',
      trackingNumber: 'WAY-JA-884501',
      trackingUrl: null,
      deliveryEstimate: null,
      lastUpdatedAt: '2026-12-03T14:20:00Z',
      items: [
        {
          title: 'Jeep Trail-Ready Heavy Canvas Field Jacket',
          sku: 'JP-FJ-OLV-L',
          shortSku: 'OLV-L',
          quantity: 1,
        },
      ],
      events: [
        {
          id: 'evt-884501-3',
          timestamp: '2026-12-03T14:20:00Z',
          statusLabel: 'Dispatched with courier — in transit to Cape Town',
          location: 'Johannesburg Hub',
        },
        {
          id: 'evt-884501-2',
          timestamp: '2026-12-02T11:30:00Z',
          statusLabel: 'In packing queue',
          location: 'Johannesburg Warehouse',
        },
        {
          id: 'evt-884501-1',
          timestamp: '2026-12-01T08:45:00Z',
          statusLabel: 'In picking queue',
          location: 'Johannesburg Warehouse',
        },
      ],
    },
  },
  {
    orderNumber: '#JA-10371',
    checkoutEmail: 'pieter.vanwyk@example.co.za',
    internalStoreUuid: 'server-only-store-ref',
    warehouseCostZar: 84.0,
    internalPickNotes: 'Delivered intact',
    shipment: {
      shipmentReference: 'SHP-JA-879112',
      warehouseStage: 'Delivered',
      shipmentStatus: 'DELIVERED',
      courierName: 'DPD Laser',
      trackingNumber: 'WAY-JA-879112',
      trackingUrl: null,
      deliveryEstimate: null,
      lastUpdatedAt: '2026-11-23T13:05:00Z',
      items: [
        {
          title: 'Jeep Expedition Fleece Half-Zip',
          sku: 'JP-FL-SND-M',
          shortSku: 'SND-M',
          quantity: 1,
        },
        {
          title: 'Jeep Trail Crew Socks (3-Pack)',
          sku: 'JP-SK-ERT-L',
          shortSku: 'ERT-L',
          quantity: 1,
        },
      ],
      events: [
        {
          id: 'evt-879112-2',
          timestamp: '2026-11-23T13:05:00Z',
          statusLabel: 'Delivered',
          location: 'Stellenbosch',
        },
        {
          id: 'evt-879112-1',
          timestamp: '2026-11-20T15:10:00Z',
          statusLabel: 'Dispatched with courier',
          location: 'Johannesburg Hub',
        },
      ],
    },
  },
  {
    orderNumber: '#JA-10495',
    checkoutEmail: 'lerato.nkosi@example.co.za',
    internalStoreUuid: 'server-only-store-ref',
    warehouseCostZar: 88.0,
    internalPickNotes: 'Courier needs complex access code',
    shipment: {
      shipmentReference: 'SHP-JA-883904',
      warehouseStage: 'Unable to deliver',
      shipmentStatus: 'EXCEPTION',
      courierName: 'Ram Courier',
      trackingNumber: 'WAY-JA-883904',
      trackingUrl: null,
      deliveryEstimate: null,
      lastUpdatedAt: '2026-12-02T11:05:00Z',
      items: [
        {
          title: 'Jeep Wrangler Heritage Leather Boots',
          sku: 'JP-BT-TAN-9',
          shortSku: 'TAN-9',
          quantity: 1,
        },
      ],
      events: [
        {
          id: 'evt-883904-2',
          timestamp: '2026-12-02T11:05:00Z',
          statusLabel: 'Unable to deliver — access code required by courier',
          location: 'Pretoria East',
        },
        {
          id: 'evt-883904-1',
          timestamp: '2026-11-27T17:00:00Z',
          statusLabel: 'Dispatched with courier',
          location: 'Johannesburg Hub',
        },
      ],
    },
  },
  {
    orderNumber: '#JA-10510',
    checkoutEmail: 'anele.dlamini@example.co.za',
    internalStoreUuid: 'server-only-store-ref',
    warehouseCostZar: 75.0,
    internalPickNotes: 'In picking queue',
    shipment: {
      shipmentReference: 'SHP-JA-885012',
      warehouseStage: 'In picking queue',
      shipmentStatus: 'PROCESSING',
      courierName: 'Warehouse Fulfilment',
      trackingNumber: null,
      trackingUrl: null,
      deliveryEstimate: null,
      lastUpdatedAt: '2026-12-04T08:15:00Z',
      items: [
        {
          title: 'Jeep Canyon Cargo Utility Pants',
          sku: 'JP-PT-KHK-32',
          shortSku: 'KHK-32',
          quantity: 1,
        },
      ],
      events: [
        {
          id: 'evt-885012-1',
          timestamp: '2026-12-04T08:15:00Z',
          statusLabel: 'In picking queue',
          location: 'Johannesburg Warehouse',
        },
      ],
    },
  },
];

export function stripOrderPrefix(raw: string | undefined | null): string {
  return (raw || '').trim().toUpperCase().replace(/^#/, '');
}

export function deriveShortSku(fullSku: string): string | undefined {
  const trimmed = fullSku.trim().toUpperCase();
  const m = trimmed.match(/^[A-Z]\d{2,4}-([A-Z0-9-]{3,})$/);
  if (m) return m[1];
  return undefined;
}

/**
 * Parses ParcelNinja UTC timestamps in `YYYYMMDDHHmmss` format or standard ISO strings.
 */
export function parseParcelNinjaTimestamp(raw: string | number | undefined | null): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  const compact = trimmed.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.\d+)?$/);
  if (compact) {
    const [, yyyy, mm, dd, hh, min, ss] = compact;
    const iso = `${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}Z`;
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }

  const spaceIso = trimmed.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.\d+)?$/);
  if (spaceIso) {
    const ms = Date.parse(`${spaceIso[1]}T${spaceIso[2]}Z`);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }

  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

export function validateApprovedTrackingUrl(
  rawUrl: string | undefined | null,
  allowedHosts: string[]
): string | null {
  if (!rawUrl || !allowedHosts.length) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    const isAllowed = allowedHosts.some(
      (allowed) => host === allowed || host.endsWith(`.${allowed}`)
    );
    return isAllowed ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export class MockParcelNinjaProvider implements ParcelNinjaProvider {
  public readonly mode = 'mock' as const;

  public async verifyAndGetShipmentsForOrder(
    rawOrderNumber: string,
    rawEmail: string
  ): Promise<OrderVerificationOutcome> {
    const targetOrder = stripOrderPrefix(rawOrderNumber);
    const targetEmail = rawEmail.trim().toLowerCase();
    if (!targetOrder || !targetEmail) {
      return { ok: false, reason: 'NOT_MATCHED' };
    }

    const matching = MOCK_PARCELNINJA_SHIPMENTS.filter(
      (s) => stripOrderPrefix(s.orderNumber) === targetOrder
    );
    if (matching.length === 0) {
      return { ok: false, reason: 'CHANNEL_ID_NOT_FOUND' };
    }

    const emails = Array.from(new Set(matching.map((m) => m.checkoutEmail.toLowerCase())));
    if (emails.length > 1) {
      return { ok: false, reason: 'EMAIL_CONFLICT' };
    }
    if (emails[0] !== targetEmail) {
      return { ok: false, reason: 'NOT_MATCHED' };
    }

    const latestUpdated =
      matching
        .map((m) => m.shipment.lastUpdatedAt)
        .sort()
        .at(-1) || null;

    return {
      ok: true,
      orderNumber: matching[0].orderNumber,
      verifiedEmail: emails[0],
      section: {
        meta: {
          sourceName: 'ParcelNinja',
          status: 'available',
          lastUpdatedAt: latestUpdated,
          servedFromCache: false,
          statusMessage: 'Simulated ParcelNinja warehouse & courier events (demo mode).',
          demoMode: true,
        },
        customerName: matching[0].customerName || null,
        contactNumber: matching[0].contactNumber || null,
        orderCreatedAtIso: matching[0].shipment.events.at(-1)?.timestamp || null,
        shipments: matching.map((m) => structuredClone(m.shipment)),
      },
    };
  }

  public async getShipmentsForVerifiedOrder(
    verifiedOrderNumber: string
  ): Promise<CustomerParcelNinjaSectionDTO> {
    const normalized = stripOrderPrefix(verifiedOrderNumber);
    const matching = MOCK_PARCELNINJA_SHIPMENTS.filter(
      (s) => stripOrderPrefix(s.orderNumber) === normalized
    );

    if (matching.length === 0) {
      return {
        meta: {
          sourceName: 'ParcelNinja',
          status: 'empty',
          lastUpdatedAt: new Date().toISOString(),
          servedFromCache: false,
          statusMessage: 'Tracking isn’t available yet.',
          demoMode: true,
        },
        channelIdNotFound: true,
        shipments: [],
      };
    }

    const latestUpdated =
      matching
        .map((m) => m.shipment.lastUpdatedAt)
        .sort()
        .at(-1) || null;

    return {
      meta: {
        sourceName: 'ParcelNinja',
        status: 'available',
        lastUpdatedAt: latestUpdated,
        servedFromCache: false,
        statusMessage: 'Simulated ParcelNinja warehouse & courier events (demo mode).',
        demoMode: true,
      },
      customerName: matching[0].customerName || null,
      contactNumber: matching[0].contactNumber || null,
      orderCreatedAtIso: matching[0].shipment.events.at(-1)?.timestamp || null,
      shipments: matching.map((m) => structuredClone(m.shipment)),
    };
  }
}

const COURIER_FAILURE_REGEX =
  /\b(courier\s+delivery\s+unsuccessful|delivery\s+unsuccessful|unsuccessful(?:\s+delivery)?|undelivered|not\s+delivered|delivery\s+failed|failed\s+delivery|unable\s+to\s+deliver|unable|exception|return(?:ed)?\s+to\s+sender)\b/i;

export function mapOutboundStatusCode(
  code?: number,
  description?: string
): CustomerShipmentDTO['shipmentStatus'] {
  switch (code) {
    case 245:
    case 247:
      return 'DELIVERED';
    case 244:
    case 300:
      return 'IN_TRANSIT';
    case 243:
    case 246:
      return 'AWAITING_COURIER';
    case 280:
    case 282:
    case 390:
      return 'EXCEPTION';
    default: {
      const normalizedDesc = (description || '').replace(/_/g, ' ').toLowerCase();
      if (COURIER_FAILURE_REGEX.test(normalizedDesc)) return 'EXCEPTION';
      if (normalizedDesc.includes('delivered')) return 'DELIVERED';
      if (normalizedDesc.includes('out for delivery')) return 'OUT_FOR_DELIVERY';
      if (normalizedDesc.includes('transit') || normalizedDesc.includes('dispatched')) {
        return 'IN_TRANSIT';
      }
      return 'PROCESSING';
    }
  }
}

type RawParcelNinjaOutbound = {
  id?: string | number;
  outboundId?: string | number;
  channelId?: string;
  clientId?: string;
  clientReference?: string;
  sourceOrderId?: string;
  reference?: string;
  trackingReference?: string;
  trackingNumber?: string;
  waybill?: string;
  courier?: string;
  deliveryService?: string;
  status?: { code?: number; description?: string };
  createDate?: string | number;
  deliveryInfo?: {
    email?: string;
    customer?: string;
    contactNo?: string;
    courierName?: string;
    trackingNo?: string;
    trackingUrl?: string;
    // Note: address & courier billing fields are never mapped to DTOs
  };
  items?: Array<{ name?: string; description?: string; itemNo?: string; qty?: number }>;
};

/**
 * Read-only live ParcelNinja provider scoped strictly to Jeep Apparel.
 * - Customer order number (e.g. J23919, J23906) is `channelId`.
 * - Warehouse shipment reference (`SHP-...`) is `clientId` (or `reference`).
 * - Internal numeric `id` is used in `GET /outbounds/{id}` and `GET /outbounds/{id}/events`.
 * - Compares direct `GET /outbounds/{id}` `deliveryInfo.email` across ALL outbounds for an order
 *   before returning any shipment data; fails closed on absent or conflicting emails or incomplete pages.
 */
export class LiveParcelNinjaProvider implements ParcelNinjaProvider {
  public readonly mode = 'live' as const;
  private readonly config: StoreIntegrationConfig;
  private readonly secretManager: SecretManagerService;
  private readonly inventoryNameCache = new Map<string, { name: string; expiresAtMs: number }>();

  constructor(config: StoreIntegrationConfig, secretManager: SecretManagerService) {
    this.config = config;
    this.secretManager = secretManager;
  }

  private async fetchParcelNinjaJson<T>(
    pathAndQuery: string,
    authHeader: string,
    storeId: string,
    timeoutMs = 10_000
  ): Promise<T> {
    const baseUrl = this.config.parcelNinjaBaseUrl.replace(/\/+$/, '');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${baseUrl}${pathAndQuery}`, {
        method: 'GET',
        headers: {
          Authorization: authHeader,
          'X-Store-Id': storeId,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`ParcelNinja returned HTTP ${res.status}.`);
      }
      return (await res.json()) as T;
    } finally {
      clearTimeout(timeout);
    }
  }

  private matchesExactChannelOrder(ob: RawParcelNinjaOutbound, targetOrder: string): boolean {
    if (ob.channelId) {
      return stripOrderPrefix(ob.channelId) === targetOrder;
    }
    if (ob.sourceOrderId) {
      return stripOrderPrefix(ob.sourceOrderId) === targetOrder;
    }
    return false;
  }

  private async collectAllMatchingOutbounds(
    targetOrder: string,
    authHeader: string,
    storeId: string
  ): Promise<RawParcelNinjaOutbound[]> {
    const byId = new Map<string, RawParcelNinjaOutbound>();
    const MAX_PAGES = 5;
    const PAGE_SIZE = 50;

    const runBoundedQuery = async (extraParams: Record<string, string>) => {
      const seenPageSignatures = new Set<string>();
      for (let page = 1; page <= MAX_PAGES; page++) {
        const params = new URLSearchParams({
          ...extraParams,
          page: String(page),
          pageSize: String(PAGE_SIZE),
        });
        const data = await this.fetchParcelNinjaJson<{ outbounds?: RawParcelNinjaOutbound[] }>(
          `/outbounds?${params.toString()}`,
          authHeader,
          storeId
        );
        const list = Array.isArray(data.outbounds) ? data.outbounds : [];
        if (list.length === 0) break;

        const signature = list.map((o) => String(o.id || o.outboundId || '')).join(',');
        if (signature && seenPageSignatures.has(signature)) {
          // Upstream ignored pagination or returned duplicate page
          throw new Error('ParcelNinja pagination returned duplicate page signature.');
        }
        seenPageSignatures.add(signature);

        for (const ob of list) {
          if (!this.matchesExactChannelOrder(ob, targetOrder)) continue;
          const numericId = String(ob.id || ob.outboundId || '').trim();
          if (!numericId) {
            throw new Error('ParcelNinja outbound record missing internal numeric id.');
          }
          byId.set(numericId, ob);
        }

        if (list.length < PAGE_SIZE) break;
      }
    };

    // Pass 1: targeted search query (still verified strictly client-side on channelId)
    await runBoundedQuery({ search: targetOrder });

    // Pass 2: recent chronological window fallback if search returned 0 exact matches
    if (byId.size === 0) {
      await runBoundedQuery({ orderBy: 'createDate', orderDirection: 'desc' });
    }

    return Array.from(byId.values());
  }

  private async lookupInventoryDisplayName(
    sku: string,
    authHeader: string,
    storeId: string
  ): Promise<string | null> {
    const cleanSku = sku.trim().toUpperCase();
    if (!cleanSku || cleanSku === 'N/A') return null;

    const cached = this.inventoryNameCache.get(cleanSku);
    if (cached && cached.expiresAtMs > Date.now()) {
      return cached.name;
    }

    try {
      type InventoryItem = { itemNo?: string; name?: string; description?: string };
      type InventoryResponse = {
        inventory?: InventoryItem[];
        items?: InventoryItem[];
        itemNo?: string;
        name?: string;
        description?: string;
      };

      const extractDisplayName = (data: InventoryResponse): string => {
        const candidates = data.inventory || data.items || (data.itemNo ? [data] : []);
        const exact = candidates.find(
          (c) => (c.itemNo || '').trim().toUpperCase() === cleanSku
        );
        return (exact?.description || exact?.name || '').trim();
      };

      let displayName = '';
      try {
        const direct = await this.fetchParcelNinjaJson<InventoryResponse>(
          `/inventory/${encodeURIComponent(cleanSku)}`,
          authHeader,
          storeId,
          5_000
        );
        displayName = extractDisplayName(direct);
      } catch {
        // Fall back to query search endpoint if direct /inventory/{sku} is unavailable
      }

      if (!displayName || displayName.toUpperCase() === cleanSku) {
        const searched = await this.fetchParcelNinjaJson<InventoryResponse>(
          `/inventory?search=${encodeURIComponent(cleanSku)}`,
          authHeader,
          storeId,
          5_000
        );
        displayName = extractDisplayName(searched);
      }

      if (displayName && displayName.toUpperCase() !== cleanSku) {
        this.inventoryNameCache.set(cleanSku, {
          name: displayName,
          expiresAtMs: Date.now() + 10 * 60_000,
        });
        return displayName;
      }
    } catch {
      // Optional display-name enrichment only; keep original item name/SKU safely
    }
    return null;
  }

  private async buildVerifiedDetailsForOrder(
    targetOrder: string,
    authHeader: string,
    storeId: string
  ): Promise<{
    details: Array<{ summary: RawParcelNinjaOutbound; detail: RawParcelNinjaOutbound }>;
  }> {
    const matchedSummaries = await this.collectAllMatchingOutbounds(
      targetOrder,
      authHeader,
      storeId
    );
    if (matchedSummaries.length === 0) {
      return { details: [] };
    }

    const details = await Promise.all(
      matchedSummaries.map(async (summary) => {
        const outboundId = String(summary.id || summary.outboundId || '').trim();
        const detail = await this.fetchParcelNinjaJson<RawParcelNinjaOutbound>(
          `/outbounds/${encodeURIComponent(outboundId)}`,
          authHeader,
          storeId
        );
        // Re-check identity on direct outbound detail read
        if (!this.matchesExactChannelOrder(detail, targetOrder) && !this.matchesExactChannelOrder(summary, targetOrder)) {
          throw new Error('ParcelNinja outbound detail identity mismatch.');
        }
        return { summary, detail };
      })
    );

    return { details };
  }

  private async mapDetailsToShipments(
    details: Array<{ summary: RawParcelNinjaOutbound; detail: RawParcelNinjaOutbound }>,
    authHeader: string,
    storeId: string
  ): Promise<CustomerShipmentDTO[]> {
    const extractShpRef = (values: Array<string | undefined | null>): string | null => {
      for (const v of values) {
        if (!v) continue;
        const m = String(v).toUpperCase().match(/\b(SHP-[A-Z0-9-]+)\b/);
        if (m) return m[1];
      }
      return null;
    };

    return Promise.all(
      details.map(async ({ summary, detail }) => {
        const outboundId = String(detail.id || summary.id || summary.outboundId || '').trim();
        let events: CustomerShipmentEventDTO[] = [];
        let eventShpRef: string | null = null;

        if (outboundId) {
          try {
            const evData = await this.fetchParcelNinjaJson<{
              events?: Array<{
                id?: string | number;
                timeStamp?: string;
                eventDate?: string;
                timestamp?: string;
                description?: string;
                status?: string;
                location?: string;
                reference?: string;
              }>;
            }>(`/outbounds/${encodeURIComponent(outboundId)}/events`, authHeader, storeId, 8_000);

            const rawEvents = evData.events || [];
            eventShpRef = extractShpRef(
              rawEvents.flatMap((e) => [e.reference, e.description, e.status])
            );

            // Parse UTC YYYYMMDDHHmmss / ISO timestamps; preserve API order on ties
            const indexed = rawEvents.map((ev, idx) => {
              const parsedTs =
                parseParcelNinjaTimestamp(ev.timeStamp) ||
                parseParcelNinjaTimestamp(ev.eventDate) ||
                parseParcelNinjaTimestamp(ev.timestamp) ||
                parseParcelNinjaTimestamp(detail.createDate || summary.createDate) ||
                new Date().toISOString();
              return {
                idx,
                ms: Date.parse(parsedTs),
                dto: {
                  id: String(ev.id || `${outboundId}-ev-${idx}`),
                  timestamp: parsedTs,
                  statusLabel: ev.description || ev.status || 'Warehouse update',
                  location: ev.location || null,
                },
              };
            });

            indexed.sort((a, b) => {
              if (b.ms !== a.ms) return b.ms - a.ms;
              return a.idx - b.idx;
            });
            events = indexed.map((entry) => entry.dto);
          } catch {
            // Preserve outbound record even if granular events fail
          }
        }

        const shpReference =
          extractShpRef([
            detail.clientId,
            summary.clientId,
            detail.reference,
            summary.reference,
            detail.clientReference,
            summary.clientReference,
            eventShpRef,
          ]) ||
          detail.clientId ||
          summary.clientId ||
          detail.reference ||
          summary.reference ||
          outboundId ||
          'Shipment';

        const statusObj = detail.status || summary.status;
        let shipmentStatus = mapOutboundStatusCode(statusObj?.code, statusObj?.description);

        const latestEventLabel = (events[0]?.statusLabel || '').replace(/_/g, ' ');
        const latestEventFailedDelivery = COURIER_FAILURE_REGEX.test(latestEventLabel);
        if (shipmentStatus !== 'DELIVERED' && latestEventFailedDelivery) {
          shipmentStatus = 'EXCEPTION';
        }

        const rawStage = (statusObj?.description || '').trim();
        const normalizedStage = rawStage.replace(/_/g, ' ');
        const warehouseStage =
          shipmentStatus === 'EXCEPTION' &&
          (COURIER_FAILURE_REGEX.test(normalizedStage) || latestEventFailedDelivery)
            ? rawStage && /courier_delivery_unsuccessful/i.test(rawStage)
              ? rawStage
              : 'COURIER_DELIVERY_UNSUCCESSFUL'
            : rawStage || 'Processing';

        const rawItems = (detail.items && detail.items.length > 0 ? detail.items : summary.items) || [];
        const items = await Promise.all(
          rawItems.map(async (item) => {
            const sku = (item.itemNo || 'N/A').trim();
            const rawName = (item.description || item.name || '').trim();
            let title = rawName || sku;
            if (!rawName || rawName.toUpperCase() === sku.toUpperCase()) {
              const enriched = await this.lookupInventoryDisplayName(sku, authHeader, storeId);
              if (enriched) title = enriched;
            }
            return {
              title,
              sku,
              shortSku: deriveShortSku(sku),
              quantity: item.qty ?? 1,
            };
          })
        );

        const deliveryInfo = detail.deliveryInfo || summary.deliveryInfo;
        const trackingNumber =
          deliveryInfo?.trackingNo ||
          detail.trackingNumber ||
          detail.waybill ||
          summary.trackingNumber ||
          summary.waybill ||
          null;
        const trackingUrl = validateApprovedTrackingUrl(
          deliveryInfo?.trackingUrl,
          this.config.allowedTrackingHosts
        );
        const courierName =
          deliveryInfo?.courierName ||
          detail.courier ||
          detail.deliveryService ||
          summary.courier ||
          summary.deliveryService ||
          'Courier';

        const latestEventTs = events.length > 0 ? events[0].timestamp : null;
        const createIso = parseParcelNinjaTimestamp(detail.createDate || summary.createDate);

        return {
          shipmentReference: shpReference,
          warehouseStage,
          shipmentStatus,
          courierName,
          trackingNumber,
          trackingUrl,
          deliveryEstimate: null,
          lastUpdatedAt: latestEventTs || createIso || new Date().toISOString(),
          items,
          events,
        };
      })
    );
  }

  public async verifyAndGetShipmentsForOrder(
    rawOrderNumber: string,
    rawEmail: string
  ): Promise<OrderVerificationOutcome> {
    if (this.config.parcelNinjaRequestedMode !== 'live') {
      return { ok: false, reason: 'UPSTREAM_UNAVAILABLE' };
    }
    const creds = await this.secretManager.getParcelNinjaCredentials();
    if (!creds) {
      return { ok: false, reason: 'UPSTREAM_UNAVAILABLE' };
    }

    const targetOrder = stripOrderPrefix(rawOrderNumber);
    const targetEmail = rawEmail.trim().toLowerCase();
    if (!targetOrder || !targetEmail) {
      return { ok: false, reason: 'NOT_MATCHED' };
    }

    const authHeader = `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}`;

    try {
      const { details } = await this.buildVerifiedDetailsForOrder(
        targetOrder,
        authHeader,
        creds.storeId
      );

      if (details.length === 0) {
        return { ok: false, reason: 'CHANNEL_ID_NOT_FOUND' };
      }

      // Check direct deliveryInfo.email on EVERY outbound for this order.
      // Evaluate explicit non-empty email conflicts/mismatches BEFORE checking missing emails
      // so a wrong email on a split order never triggers fallback verification.
      const normalizedDetailEmails = details.map(({ detail }) =>
        (detail.deliveryInfo?.email || '').trim().toLowerCase()
      );
      const distinctNonEmptyEmails = Array.from(
        new Set(normalizedDetailEmails.filter(Boolean))
      );

      if (distinctNonEmptyEmails.length > 1) {
        return { ok: false, reason: 'EMAIL_CONFLICT' };
      }

      if (distinctNonEmptyEmails.length === 1 && distinctNonEmptyEmails[0] !== targetEmail) {
        return { ok: false, reason: 'NOT_MATCHED' };
      }

      if (normalizedDetailEmails.some((em) => !em)) {
        return { ok: false, reason: 'VERIFICATION_ABSENT' };
      }

      const shipments = await this.mapDetailsToShipments(details, authHeader, creds.storeId);
      const customerName =
        details.map((d) => (d.detail.deliveryInfo?.customer || '').trim()).find(Boolean) || null;
      const contactNumber =
        details.map((d) => (d.detail.deliveryInfo?.contactNo || '').trim()).find(Boolean) || null;
      const orderCreatedAtIso =
        details
          .map(
            (d) =>
              parseParcelNinjaTimestamp(d.detail.createDate) ||
              parseParcelNinjaTimestamp(d.summary.createDate)
          )
          .filter((v): v is string => Boolean(v))
          .sort()
          .at(0) || null;

      return {
        ok: true,
        orderNumber: targetOrder,
        verifiedEmail: distinctNonEmptyEmails[0],
        section: {
          meta: {
            sourceName: 'ParcelNinja',
            status: 'available',
            lastUpdatedAt: shipments.map((s) => s.lastUpdatedAt).sort().at(-1) || null,
            servedFromCache: false,
            statusMessage: null,
            demoMode: false,
          },
          customerName,
          contactNumber,
          orderCreatedAtIso,
          shipments,
        },
      };
    } catch {
      return { ok: false, reason: 'UPSTREAM_UNAVAILABLE' };
    }
  }

  public async getShipmentsForVerifiedOrder(
    verifiedOrderNumber: string
  ): Promise<CustomerParcelNinjaSectionDTO> {
    if (this.config.parcelNinjaRequestedMode !== 'live') {
      throw new Error('ParcelNinja live mode is disabled.');
    }

    const creds = await this.secretManager.getParcelNinjaCredentials();
    if (!creds) {
      throw new Error('ParcelNinja Jeep Apparel credentials not provisioned.');
    }

    const targetOrder = stripOrderPrefix(verifiedOrderNumber);
    const authHeader = `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}`;

    const { details } = await this.buildVerifiedDetailsForOrder(
      targetOrder,
      authHeader,
      creds.storeId
    );

    if (details.length === 0) {
      return {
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

    const shipments = await this.mapDetailsToShipments(details, authHeader, creds.storeId);
    const customerName =
      details.map((d) => (d.detail.deliveryInfo?.customer || '').trim()).find(Boolean) || null;
    const contactNumber =
      details.map((d) => (d.detail.deliveryInfo?.contactNo || '').trim()).find(Boolean) || null;
    const orderCreatedAtIso =
      details
        .map(
          (d) =>
            parseParcelNinjaTimestamp(d.detail.createDate) ||
            parseParcelNinjaTimestamp(d.summary.createDate)
        )
        .filter((v): v is string => Boolean(v))
        .sort()
        .at(0) || null;

    return {
      meta: {
        sourceName: 'ParcelNinja',
        status: 'available',
        lastUpdatedAt: shipments.map((s) => s.lastUpdatedAt).sort().at(-1) || null,
        servedFromCache: false,
        statusMessage: null,
        demoMode: false,
      },
      customerName,
      contactNumber,
      orderCreatedAtIso,
      shipments,
    };
  }

  public async probeConnectivity(): Promise<Record<string, unknown>> {
    if (this.config.parcelNinjaRequestedMode !== 'live') {
      return { ok: false, reason: 'mock_mode' };
    }
    const creds = await this.secretManager.getParcelNinjaCredentials();
    if (!creds) {
      return { ok: false, reason: 'missing_credentials' };
    }
    const authHeader = `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}`;
    try {
      const listData = await this.fetchParcelNinjaJson<Record<string, unknown>>(
        '/outbounds?page=1&pageSize=1&orderBy=createDate&orderDirection=desc',
        authHeader,
        creds.storeId,
        8_000
      );
      const outbounds = Array.isArray(listData.outbounds)
        ? (listData.outbounds as RawParcelNinjaOutbound[])
        : [];
      if (outbounds.length === 0) {
        return {
          ok: true,
          listKeys: Object.keys(listData),
          outboundCount: 0,
        };
      }

      const first = outbounds[0];
      const numericId = String(first.id || first.outboundId || '').trim();
      const channelOrder = first.channelId ? stripOrderPrefix(first.channelId) : '';

      let detail: RawParcelNinjaOutbound | null = null;
      let detailError: string | null = null;
      if (numericId) {
        try {
          detail = await this.fetchParcelNinjaJson<RawParcelNinjaOutbound>(
            `/outbounds/${encodeURIComponent(numericId)}`,
            authHeader,
            creds.storeId,
            8_000
          );
        } catch (err) {
          detailError = err instanceof Error ? err.message : 'detail_error';
        }
      }

      let searchByOrderWorked: boolean | null = null;
      if (channelOrder) {
        try {
          const searchData = await this.fetchParcelNinjaJson<{ outbounds?: RawParcelNinjaOutbound[] }>(
            `/outbounds?search=${encodeURIComponent(channelOrder)}&page=1&pageSize=10`,
            authHeader,
            creds.storeId,
            8_000
          );
          const hits = Array.isArray(searchData.outbounds) ? searchData.outbounds : [];
          searchByOrderWorked = hits.some((h) => this.matchesExactChannelOrder(h, channelOrder));
        } catch {
          searchByOrderWorked = false;
        }
      }

      const targetDetail = detail || first;
      const dInfo = (targetDetail.deliveryInfo || {}) as Record<string, unknown>;
      const rawTrackingUrl =
        typeof dInfo.trackingUrl === 'string' ? dInfo.trackingUrl.trim() : '';
      let trackingUrlHost: string | null = null;
      if (rawTrackingUrl) {
        try {
          trackingUrlHost = new URL(rawTrackingUrl).hostname;
        } catch {
          trackingUrlHost = 'invalid_url';
        }
      }
      const items = Array.isArray(targetDetail.items) ? targetDetail.items : [];
      const firstItem = (items[0] || null) as Record<string, unknown> | null;
      const firstSku = firstItem && typeof firstItem.itemNo === 'string' ? firstItem.itemNo.trim() : '';
      const hasInlineItemName = Boolean(
        firstItem &&
          ((typeof firstItem.description === 'string' && firstItem.description.trim()) ||
            (typeof firstItem.name === 'string' && firstItem.name.trim()))
      );
      const inventoryLookupNameFound = firstSku
        ? Boolean(await this.lookupInventoryDisplayName(firstSku, authHeader, creds.storeId))
        : false;

      const rawCreateDate = targetDetail.createDate ?? first.createDate;
      const createDateParsedOk = Boolean(parseParcelNinjaTimestamp(rawCreateDate));

      return {
        ok: true,
        listKeys: Object.keys(listData),
        detailKeys: Object.keys(targetDetail as Record<string, unknown>),
        detailError,
        hasChannelId: Boolean(targetDetail.channelId),
        hasClientId: Boolean(targetDetail.clientId),
        hasCreateDate: Boolean(rawCreateDate),
        createDateParsedOk,
        hasDeliveryEmail: Boolean(
          typeof dInfo.email === 'string' && dInfo.email.trim().includes('@')
        ),
        searchByOrderWorked,
        deliveryInfoKeys: Object.keys(dInfo),
        hasTrackingNo: Boolean(dInfo.trackingNo || targetDetail.trackingNumber || targetDetail.waybill),
        hasTrackingUrl: Boolean(rawTrackingUrl),
        trackingUrlHost,
        trackingUrlAllowedByConfig: Boolean(
          validateApprovedTrackingUrl(rawTrackingUrl, this.config.allowedTrackingHosts)
        ),
        allowedTrackingHostsConfiguredCount: this.config.allowedTrackingHosts.length,
        itemCount: items.length,
        firstItemKeys: firstItem ? Object.keys(firstItem) : [],
        hasInlineItemName,
        inventoryLookupNameFound,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'ParcelNinja probe failed',
      };
    }
  }
}
