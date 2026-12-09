import type {
  CustomerCombinedOrderDTO,
  CustomerFreshdeskNoticeSectionDTO,
  CustomerOrderSummarySectionDTO,
  CustomerParcelNinjaSectionDTO,
  CustomerReturnGoSectionDTO,
  CustomerShopifyOrderSectionDTO,
  CustomerSupportReplyDTO,
  CustomerWarehouseNoticesSectionDTO,
  MissingItemCheckResultDTO,
} from '../../src/types/portal.ts';
import type { StoreIntegrationConfig } from '../config/storeConfig.ts';
import type { VerifiedCustomerSession } from '../middleware/customerAccess.ts';
import type { FreshdeskNoticeProvider } from './freshdeskNoticeProvider.ts';
import type { WarehouseNoticeProvider } from './googleSheetsNoticeProvider.ts';
import type { CustomerOrderProvider } from './orderProvider.ts';
import { MockParcelNinjaProvider, type ParcelNinjaProvider } from './parcelNinjaProvider.ts';
import { MockReturnGoProvider, type ReturnGoProvider } from './returnGoProvider.ts';
import type { OrderSectionCache } from './sectionCache.ts';
import type {
  ShopifyMcpOrderProvider,
  ShopifyOrderContactResult,
} from './shopifyMcpProvider.ts';

function normalizeContactValue(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.includes('@') ||
    /^(unavailable|n\/a|none|null|undefined|-+)$/i.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export type SimulatedSourceOutage =
  | 'orderSummary'
  | 'parcelninja'
  | 'returngo'
  | 'warehouseNotices'
  | 'freshdesk';

/**
 * Aggregates read-only customer-safe order details across:
 * 1. ParcelNinja (verified shipments, direct deliveryInfo.email match, tracking)
 * 2. Warehouse Notices (restricted Google Sheet: missing-item blocks & today's unfulfilled alert)
 * 3. ReturnGO (exact Jeep RMA status & affected items)
 * 4. Optional Freshdesk customer-safe support email/ticket reference lookup
 */
export class OrderAggregationService {
  private readonly config: StoreIntegrationConfig;
  private readonly orderProvider: CustomerOrderProvider;
  private readonly shopifyMcpProvider?: ShopifyMcpOrderProvider;
  private readonly parcelNinjaProvider: ParcelNinjaProvider;
  private readonly returnGoProvider: ReturnGoProvider;
  private readonly warehouseNoticeProvider: WarehouseNoticeProvider;
  private readonly freshdeskNoticeProvider: FreshdeskNoticeProvider;
  private readonly cache: OrderSectionCache;
  private readonly getVerifiedEmail?: (sessionId: string) => string | null;

  constructor(params: {
    config: StoreIntegrationConfig;
    orderProvider: CustomerOrderProvider;
    shopifyMcpProvider?: ShopifyMcpOrderProvider;
    parcelNinjaProvider: ParcelNinjaProvider;
    returnGoProvider: ReturnGoProvider;
    warehouseNoticeProvider: WarehouseNoticeProvider;
    freshdeskNoticeProvider: FreshdeskNoticeProvider;
    cache: OrderSectionCache;
    getVerifiedEmail?: (sessionId: string) => string | null;
  }) {
    this.config = params.config;
    this.orderProvider = params.orderProvider;
    this.shopifyMcpProvider = params.shopifyMcpProvider;
    this.parcelNinjaProvider = params.parcelNinjaProvider;
    this.returnGoProvider = params.returnGoProvider;
    this.warehouseNoticeProvider = params.warehouseNoticeProvider;
    this.freshdeskNoticeProvider = params.freshdeskNoticeProvider;
    this.cache = params.cache;
    this.getVerifiedEmail = params.getVerifiedEmail;
  }

  private async resolveOrderSummarySection(
    session: VerifiedCustomerSession,
    simulateFailure?: SimulatedSourceOutage
  ): Promise<CustomerOrderSummarySectionDTO> {
    const orderNumber = session.orderNumber;
    const isDemo = this.config.parcelNinjaRequestedMode !== 'live';

    if (!isDemo || !orderNumber.toUpperCase().startsWith('#JA-')) {
      return {
        meta: {
          sourceName: 'Order Summary',
          status: 'empty',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: null,
          demoMode: false,
        },
        data: null,
      };
    }

    if (simulateFailure !== 'orderSummary') {
      const fresh = this.cache.getFresh<CustomerOrderSummarySectionDTO>(
        session,
        orderNumber,
        'orderSummary'
      );
      if (fresh) {
        return {
          ...fresh.payload,
          meta: {
            ...fresh.payload.meta,
            servedFromCache: true,
          },
        };
      }
    }

    try {
      if (isDemo && simulateFailure === 'orderSummary') {
        throw new Error('Simulated order summary outage');
      }

      const result = await this.orderProvider.getVerifiedOrderSummarySection(orderNumber);
      if (result.ok) {
        this.cache.set(session, orderNumber, 'orderSummary', result.section);
        return result.section;
      }

      return {
        meta: {
          sourceName: 'Order Summary',
          status: 'empty',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: null,
          demoMode: isDemo,
        },
        data: null,
      };
    } catch {
      return {
        meta: {
          sourceName: 'Order Summary',
          status: 'unavailable',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: 'Order summary service is temporarily unavailable.',
          demoMode: isDemo,
        },
        data: null,
      };
    }
  }

  private async resolveShopifyOrderSection(
    session: VerifiedCustomerSession
  ): Promise<CustomerShopifyOrderSectionDTO> {
    const orderNumber = session.orderNumber;
    const isDemo = this.config.parcelNinjaRequestedMode !== 'live';

    if (!this.shopifyMcpProvider || (isDemo && orderNumber.toUpperCase().startsWith('#JA-'))) {
      return {
        meta: {
          sourceName: 'Shopify',
          status: 'empty',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: 'Product details are unavailable for this order.',
          demoMode: isDemo,
        },
        data: null,
      };
    }

    const fresh = this.cache.getFresh<CustomerShopifyOrderSectionDTO>(
      session,
      orderNumber,
      'shopifyOrder'
    );
    if (fresh) {
      return {
        ...fresh.payload,
        meta: {
          ...fresh.payload.meta,
          servedFromCache: true,
        },
      };
    }

    try {
      const section = await this.shopifyMcpProvider.getOrderForVerifiedOrder(orderNumber);
      if (section.meta.status === 'available' || section.meta.status === 'empty') {
        this.cache.set(session, orderNumber, 'shopifyOrder', section);
      }
      return section;
    } catch {
      const stale = this.cache.getStaleFallback<CustomerShopifyOrderSectionDTO>(
        session,
        orderNumber,
        'shopifyOrder'
      );
      if (stale) {
        return {
          ...stale.payload,
          meta: {
            ...stale.payload.meta,
            status: 'stale',
            servedFromCache: true,
            lastUpdatedAt: stale.cachedAtIso,
          },
        };
      }
      return {
        meta: {
          sourceName: 'Shopify',
          status: 'unavailable',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: 'Product details are temporarily unavailable.',
          demoMode: false,
        },
        data: null,
      };
    }
  }

  private async resolveShopifyContactSection(
    session: VerifiedCustomerSession
  ): Promise<ShopifyOrderContactResult> {
    const orderNumber = session.orderNumber;
    const isDemo = this.config.parcelNinjaRequestedMode !== 'live';

    if (
      !this.shopifyMcpProvider ||
      typeof this.shopifyMcpProvider.getOrderContactForVerifiedOrder !== 'function' ||
      (isDemo && orderNumber.toUpperCase().startsWith('#JA-'))
    ) {
      return { ok: false, customerName: null, contactNumber: null };
    }

    const fresh = this.cache.getFresh<ShopifyOrderContactResult>(
      session,
      orderNumber,
      'shopifyContact'
    );
    if (fresh) {
      return fresh.payload;
    }

    try {
      const result = await this.shopifyMcpProvider.getOrderContactForVerifiedOrder(orderNumber);
      if (result.ok) {
        this.cache.set(session, orderNumber, 'shopifyContact', result);
      }
      return result;
    } catch {
      return { ok: false, customerName: null, contactNumber: null };
    }
  }

  private async resolveParcelNinjaSection(
    session: VerifiedCustomerSession,
    simulateFailure?: SimulatedSourceOutage
  ): Promise<CustomerParcelNinjaSectionDTO> {
    const orderNumber = session.orderNumber;
    const isDemo = this.config.parcelNinjaRequestedMode !== 'live';

    if (simulateFailure !== 'parcelninja') {
      const fresh = this.cache.getFresh<CustomerParcelNinjaSectionDTO>(
        session,
        orderNumber,
        'parcelNinja'
      );
      if (fresh) {
        return {
          ...fresh.payload,
          meta: {
            ...fresh.payload.meta,
            servedFromCache: true,
          },
        };
      }
    }

    try {
      if (isDemo && simulateFailure === 'parcelninja') {
        throw new Error('Simulated ParcelNinja outage');
      }

      const provider =
        isDemo && orderNumber.toUpperCase().startsWith('#JA-')
          ? new MockParcelNinjaProvider()
          : this.parcelNinjaProvider;
      const section = await provider.getShipmentsForVerifiedOrder(orderNumber);
      this.cache.set(session, orderNumber, 'parcelNinja', section);
      return section;
    } catch {
      const stale = this.cache.getStaleFallback<CustomerParcelNinjaSectionDTO>(
        session,
        orderNumber,
        'parcelNinja'
      );
      if (stale) {
        return {
          ...stale.payload,
          meta: {
            ...stale.payload.meta,
            status: 'stale',
            servedFromCache: true,
            lastUpdatedAt: stale.cachedAtIso,
            statusMessage:
              'Warehouse & shipment tracking service is temporarily unavailable; showing cached snapshot.',
          },
        };
      }

      return {
        meta: {
          sourceName: 'ParcelNinja',
          status: 'unavailable',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: 'Warehouse & shipment tracking service unavailable.',
          demoMode: isDemo,
        },
        shipments: [],
      };
    }
  }

  private async resolveReturnGoSection(
    session: VerifiedCustomerSession,
    simulateFailure?: SimulatedSourceOutage
  ): Promise<CustomerReturnGoSectionDTO> {
    const orderNumber = session.orderNumber;
    const isDemo = this.config.returnGoRequestedMode !== 'live';

    if (simulateFailure !== 'returngo') {
      const fresh = this.cache.getFresh<CustomerReturnGoSectionDTO>(
        session,
        orderNumber,
        'returnGo'
      );
      if (fresh) {
        return {
          ...fresh.payload,
          meta: {
            ...fresh.payload.meta,
            servedFromCache: true,
          },
        };
      }
    }

    try {
      if (this.config.requestedMode !== 'live' && simulateFailure === 'returngo') {
        throw new Error('Simulated ReturnGO outage');
      }

      const useMock =
        this.config.returnGoRequestedMode !== 'live' ||
        (this.config.parcelNinjaRequestedMode !== 'live' &&
          orderNumber.toUpperCase().startsWith('#JA-'));

      const provider = useMock ? new MockReturnGoProvider() : this.returnGoProvider;
      const section = await provider.getReturnsForVerifiedOrder(orderNumber);
      this.cache.set(session, orderNumber, 'returnGo', section);
      return section;
    } catch {
      const stale = this.cache.getStaleFallback<CustomerReturnGoSectionDTO>(
        session,
        orderNumber,
        'returnGo'
      );
      if (stale) {
        return {
          ...stale.payload,
          meta: {
            ...stale.payload.meta,
            status: 'stale',
            servedFromCache: true,
            lastUpdatedAt: stale.cachedAtIso,
            statusMessage:
              'Returns service is temporarily unavailable; showing cached return snapshot.',
          },
        };
      }

      return {
        meta: {
          sourceName: 'ReturnGO',
          status: 'unavailable',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: 'Return status could not be checked right now.',
          demoMode: isDemo,
        },
        returns: [],
      };
    }
  }

  private async resolveWarehouseNoticesSection(
    session: VerifiedCustomerSession,
    parcelNinja: CustomerParcelNinjaSectionDTO,
    paidDateIso: string | null,
    orderFulfillmentStatus?: CustomerOrderSummarySectionDTO['data'] extends infer D
      ? D extends { fulfillmentStatus: infer F }
        ? F | null
        : null
      : null,
    simulateFailure?: SimulatedSourceOutage,
    bypassCache = false
  ): Promise<CustomerWarehouseNoticesSectionDTO> {
    const orderNumber = session.orderNumber;

    if (!bypassCache && simulateFailure !== 'warehouseNotices') {
      const fresh = this.cache.getFresh<CustomerWarehouseNoticesSectionDTO>(
        session,
        orderNumber,
        'warehouseNotices'
      );
      if (fresh) {
        return {
          ...fresh.payload,
          meta: {
            ...fresh.payload.meta,
            servedFromCache: true,
          },
        };
      }
    }

    try {
      if (this.config.requestedMode !== 'live' && simulateFailure === 'warehouseNotices') {
        throw new Error('Simulated warehouse notice outage');
      }

      const section = await this.warehouseNoticeProvider.getNoticesForVerifiedOrder({
        orderNumber,
        shipments: parcelNinja.shipments,
        paidDateIso,
        orderFulfillmentStatus: orderFulfillmentStatus || null,
      });

      if (section.meta.status === 'available' || section.meta.status === 'empty') {
        this.cache.set(session, orderNumber, 'warehouseNotices', section);
      }
      return section;
    } catch {
      return {
        meta: {
          sourceName: 'Warehouse Notices',
          status: 'unavailable',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: "We couldn't check warehouse notices right now.",
          demoMode: false,
        },
        missingItems: [],
        fulfilmentDelay: null,
        needsReview: false,
        missingItemsCheckStatus: 'unavailable',
        missingItemsCheckMessage: "We couldn't check warehouse notices right now.",
        fulfilmentDelayCheckStatus: 'unavailable',
        fulfilmentDelayCheckMessage: "We couldn't check warehouse notices right now.",
      };
    }
  }

  private async resolveFreshdeskNoticeSection(
    session: VerifiedCustomerSession,
    shipmentReferences: string[],
    simulateFailure?: SimulatedSourceOutage
  ): Promise<CustomerFreshdeskNoticeSectionDTO> {
    const orderNumber = session.orderNumber;

    if (simulateFailure !== 'freshdesk') {
      const fresh = this.cache.getFresh<CustomerFreshdeskNoticeSectionDTO>(
        session,
        orderNumber,
        'freshdeskNotices'
      );
      if (fresh) {
        return {
          ...fresh.payload,
          meta: {
            ...fresh.payload.meta,
            servedFromCache: true,
          },
        };
      }
    }

    try {
      if (this.config.requestedMode !== 'live' && simulateFailure === 'freshdesk') {
        throw new Error('Simulated Freshdesk outage');
      }

      const section = await this.freshdeskNoticeProvider.getNoticesForVerifiedShipments(
        shipmentReferences
      );
      if (section.meta.status === 'available' || section.meta.status === 'empty') {
        this.cache.set(session, orderNumber, 'freshdeskNotices', section);
      }
      return section;
    } catch {
      return {
        meta: {
          sourceName: 'Freshdesk',
          status: 'unavailable',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: 'Support notice check unavailable.',
          demoMode: false,
        },
        notices: [],
      };
    }
  }

  private async resolveSupportReply(
    session: VerifiedCustomerSession,
    shipmentReferences: string[],
    simulateFailure?: SimulatedSourceOutage
  ): Promise<CustomerSupportReplyDTO> {
    const orderNumber = session.orderNumber;
    if (simulateFailure !== 'freshdesk') {
      const fresh = this.cache.getFresh<CustomerSupportReplyDTO>(
        session,
        orderNumber,
        'freshdeskSupportReply'
      );
      if (fresh) return fresh.payload;
    }

    const customerEmail = this.getVerifiedEmail ? this.getVerifiedEmail(session.sessionId) : null;
    const reply = await this.freshdeskNoticeProvider.lookupSupportReplyForVerifiedCustomer({
      customerEmail,
      orderNumber,
      shipmentReferences,
    });

    if (reply.status !== 'unavailable') {
      this.cache.set(session, orderNumber, 'freshdeskSupportReply', reply);
    }
    return reply;
  }

  public async getCombinedVerifiedOrder(
    session: VerifiedCustomerSession,
    options?: {
      simulateFailure?: SimulatedSourceOutage;
      preloadedParcelNinja?: CustomerParcelNinjaSectionDTO;
    }
  ): Promise<
    | { ok: true; order: CustomerCombinedOrderDTO }
    | { ok: false; status: number; code: string; error: string }
  > {
    const simulateFailure =
      this.config.requestedMode === 'mock' ? options?.simulateFailure : undefined;

    if (options?.preloadedParcelNinja) {
      this.cache.set(session, session.orderNumber, 'parcelNinja', options.preloadedParcelNinja);
    }

    const [orderSummary, shopifyOrder, parcelNinja, returnGo] = await Promise.all([
      this.resolveOrderSummarySection(session, simulateFailure),
      this.resolveShopifyOrderSection(session),
      options?.preloadedParcelNinja
        ? Promise.resolve(options.preloadedParcelNinja)
        : this.resolveParcelNinjaSection(session, simulateFailure),
      this.resolveReturnGoSection(session, simulateFailure),
    ]);

    if (
      orderSummary.meta.status !== 'available' &&
      shopifyOrder.meta.status !== 'available' &&
      shopifyOrder.meta.status !== 'unavailable' &&
      parcelNinja.shipments.length === 0 &&
      returnGo.returns.length === 0 &&
      parcelNinja.meta.status !== 'available' &&
      !parcelNinja.channelIdNotFound
    ) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        error: 'Order could not be loaded.',
      };
    }

    const shipmentRefs = parcelNinja.shipments.map((s) => s.shipmentReference);
    const paidDateIso =
      orderSummary.data?.createdAt ||
      shopifyOrder.data?.createdAt ||
      parcelNinja.orderCreatedAtIso ||
      null;
    const orderFulfillmentStatus = orderSummary.data?.fulfillmentStatus || null;
    const [warehouseNotices, freshdeskNotices, supportReply] = await Promise.all([
      this.resolveWarehouseNoticesSection(
        session,
        parcelNinja,
        paidDateIso,
        orderFulfillmentStatus,
        simulateFailure,
        Boolean(options?.preloadedParcelNinja)
      ),
      this.resolveFreshdeskNoticeSection(session, shipmentRefs, simulateFailure),
      this.resolveSupportReply(session, shipmentRefs, simulateFailure),
    ]);

    const anyDemo =
      orderSummary.meta.demoMode ||
      parcelNinja.meta.demoMode ||
      returnGo.meta.demoMode;

    const pnName = normalizeContactValue(parcelNinja.customerName);
    const pnPhone = normalizeContactValue(parcelNinja.contactNumber);
    const shopifyContact =
      !pnName || !pnPhone
        ? await this.resolveShopifyContactSection(session)
        : { ok: true, customerName: null, contactNumber: null };

    const customerDetails = {
      customerName:
        pnName ||
        normalizeContactValue(shopifyContact.customerName) ||
        normalizeContactValue(shopifyOrder.data?.customerName) ||
        null,
      contactNumber:
        pnPhone ||
        normalizeContactValue(shopifyContact.contactNumber) ||
        normalizeContactValue(shopifyOrder.data?.contactNumber) ||
        null,
    };

    return {
      ok: true,
      order: {
        orderNumber: session.orderNumber,
        demoMode: anyDemo,
        demoNotice: anyDemo
          ? 'Demo data active for unconfigured sources.'
          : null,
        customerDetails,
        supportReply,
        orderSummary,
        shopifyOrder,
        parcelNinja,
        returnGo,
        warehouseNotices,
        freshdeskNotices,
      },
    };
  }

  public async checkMissingItemForVerifiedOrder(
    session: VerifiedCustomerSession,
    input: { sku: string; itemTitle?: string }
  ): Promise<
    | { ok: true; result: MissingItemCheckResultDTO }
    | { ok: false; status: number; code: string; error: string }
  > {
    const selectedSku = input.sku.trim();
    if (!selectedSku) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_SKU',
        error: 'Select an item to check.',
      };
    }

    const [orderSummary, parcelNinja] = await Promise.all([
      this.resolveOrderSummarySection(session),
      this.resolveParcelNinjaSection(session),
    ]);

    const warehouseNotices = await this.resolveWarehouseNoticesSection(
      session,
      parcelNinja,
      orderSummary.data?.createdAt || parcelNinja.orderCreatedAtIso || null,
      orderSummary.data?.fulfillmentStatus || null
    );

    const matchedLineItem = orderSummary.data?.lineItems.find(
      (item) => item.sku.trim().toUpperCase() === selectedSku.toUpperCase()
    );
    const matchedParcelItem = parcelNinja.shipments
      .flatMap((s) => s.items)
      .find((item) => item.sku.trim().toUpperCase() === selectedSku.toUpperCase());

    const resolvedTitle =
      input.itemTitle?.trim() || matchedLineItem?.title || matchedParcelItem?.title || selectedSku;

    const shipmentReferences = parcelNinja.shipments
      .map((s) => s.shipmentReference)
      .filter((ref) => /^SHP-[A-Z0-9-]+$/i.test(ref));

    const targetSkuUpper = selectedSku.toUpperCase();
    const targetShortSku = targetSkuUpper.replace(/^[A-Z]\d{2,4}-/, '');
    const matchedMissing =
      warehouseNotices.missingItems.find((m) => {
        const mSku = m.sku.trim().toUpperCase();
        const mShort = (m.shortSku || mSku.replace(/^[A-Z]\d{2,4}-/, '')).trim().toUpperCase();
        return (
          mSku === targetSkuUpper ||
          mShort === targetSkuUpper ||
          (Boolean(targetShortSku) && (mSku === targetShortSku || mShort === targetShortSku))
        );
      }) || null;

    const sourceUnavailable =
      warehouseNotices.missingItemsCheckStatus === 'unavailable' ||
      (!warehouseNotices.missingItemsCheckStatus && warehouseNotices.meta.status === 'unavailable');
    const confirmedMissing = Boolean(matchedMissing);
    const needsReview = !confirmedMissing && warehouseNotices.needsReview && !sourceUnavailable;

    const paymentStatus = orderSummary.data?.paymentStatus;
    const refundStatus: MissingItemCheckResultDTO['refundStatus'] = !paymentStatus
      ? 'UNKNOWN'
      : paymentStatus === 'REFUNDED'
        ? 'REFUNDED'
        : paymentStatus === 'PARTIALLY_REFUNDED'
          ? 'PARTIALLY_REFUNDED'
          : 'NOT_YET_REFUNDED';

    const recommendedAction: MissingItemCheckResultDTO['recommendedAction'] = confirmedMissing
      ? 'MISSING_CONFIRMED'
      : needsReview
        ? 'NEEDS_REVIEW'
        : sourceUnavailable
          ? 'UNAVAILABLE'
          : 'NO_SHORTAGE_NOTICE';

    return {
      ok: true,
      result: {
        orderNumber: session.orderNumber,
        selectedSku,
        selectedItemTitle: matchedMissing?.itemTitle || resolvedTitle,
        shipmentReferences: matchedMissing
          ? [matchedMissing.shipmentReference]
          : shipmentReferences,
        confirmedMissing,
        matchedQuantity: matchedMissing ? matchedMissing.quantity : null,
        sourceUnavailable,
        needsReview,
        refundStatus,
        recommendedAction,
        matchedNoticeSummary: matchedMissing ? matchedMissing.noticeSummary : null,
        checkedAtIso: new Date().toISOString(),
      },
    };
  }
}
