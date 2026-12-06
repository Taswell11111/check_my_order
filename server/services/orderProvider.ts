import type {
  CustomerOrderLineItemDTO,
  CustomerOrderSummarySectionDTO,
  DemoOrderScenarioHint,
  FinancialStatus,
  FulfillmentStatus,
} from '../../src/types/portal.ts';

export interface VerifiedMatchRecord {
  orderNumber: string;
  storedEmail: string;
}

export type OrderSummarySectionResult =
  | { ok: true; section: CustomerOrderSummarySectionDTO }
  | { ok: false; code: 'NOT_FOUND' | 'CONNECTION_ERROR'; message: string; status: number };

export interface CustomerOrderProvider {
  readonly mode: 'mock';
  matchOrderAndEmail(
    orderNumber: string,
    email: string
  ): Promise<VerifiedMatchRecord | null>;
  getVerifiedOrderSummarySection(verifiedOrderNumber: string): Promise<OrderSummarySectionResult>;
  listDemoScenarios(): DemoOrderScenarioHint[];
}

interface MockOrderInternalRecord {
  checkoutEmail: string;
  scenarioLabel: string;
  /** Internal fields explicitly excluded from CustomerOrderSummarySectionDTO */
  internalNotes: string;
  internalTags: string[];
  fraudRiskLevel: 'LOW' | 'MEDIUM';
  order: {
    orderNumber: string;
    createdAt: string;
    lastUpdatedAt: string;
    currency: string;
    subtotalPrice: number;
    shippingPrice: number;
    taxPrice: number;
    totalPrice: number;
    paymentStatus: FinancialStatus;
    fulfillmentStatus: FulfillmentStatus;
    lineItems: CustomerOrderLineItemDTO[];
  };
}

const MOCK_ORDERS: MockOrderInternalRecord[] = [
  {
    checkoutEmail: 'thabo.mokoena@example.co.za',
    scenarioLabel: 'Split fulfilment (2 shipments), no returns',
    internalNotes: 'VIP repeat buyer — internal warehouse note only',
    internalTags: ['black-november', 'split-dispatch'],
    fraudRiskLevel: 'LOW',
    order: {
      orderNumber: '#JA-10482',
      createdAt: '2026-11-27T09:14:00Z',
      lastUpdatedAt: '2026-12-03T14:20:00Z',
      currency: 'ZAR',
      subtotalPrice: 2898.0,
      shippingPrice: 95.0,
      taxPrice: 390.39,
      totalPrice: 2993.0,
      paymentStatus: 'PAID',
      fulfillmentStatus: 'PARTIALLY_FULFILLED',
      lineItems: [
        {
          id: 'li-10482-1',
          title: 'Jeep Trail-Ready Heavy Canvas Field Jacket',
          variantTitle: 'Olive Drab / L',
          sku: 'JP-FJ-OLV-L',
          quantity: 1,
          unitPrice: 2199.0,
          lineTotal: 2199.0,
        },
        {
          id: 'li-10482-2',
          title: 'Jeep Overland Ripstop Cap',
          variantTitle: 'Charcoal / One Size',
          sku: 'JP-CAP-CHR-OS',
          quantity: 1,
          unitPrice: 699.0,
          lineTotal: 699.0,
        },
      ],
    },
  },
  {
    checkoutEmail: 'pieter.vanwyk@example.co.za',
    scenarioLabel: 'Delivered order with 2 returns (pending refund + exchange)',
    internalNotes: 'Inspect fleece zip before crediting',
    internalTags: ['return-active'],
    fraudRiskLevel: 'LOW',
    order: {
      orderNumber: '#JA-10371',
      createdAt: '2026-11-18T11:30:00Z',
      lastUpdatedAt: '2026-12-02T09:10:00Z',
      currency: 'ZAR',
      subtotalPrice: 1598.0,
      shippingPrice: 95.0,
      taxPrice: 220.83,
      totalPrice: 1693.0,
      paymentStatus: 'PAID',
      fulfillmentStatus: 'DELIVERED',
      lineItems: [
        {
          id: 'li-10371-1',
          title: 'Jeep Expedition Fleece Half-Zip',
          variantTitle: 'Sandstone / M',
          sku: 'JP-FL-SND-M',
          quantity: 1,
          unitPrice: 1199.0,
          lineTotal: 1199.0,
        },
        {
          id: 'li-10371-2',
          title: 'Jeep Trail Crew Socks (3-Pack)',
          variantTitle: 'Mixed Earth / L',
          sku: 'JP-SK-ERT-L',
          quantity: 1,
          unitPrice: 399.0,
          lineTotal: 399.0,
        },
      ],
    },
  },
  {
    checkoutEmail: 'lerato.nkosi@example.co.za',
    scenarioLabel: 'Courier exception + ReturnGO unavailable fallback',
    internalNotes: 'Driver called customer — gate code missing',
    internalTags: ['courier-exception'],
    fraudRiskLevel: 'LOW',
    order: {
      orderNumber: '#JA-10495',
      createdAt: '2026-11-24T16:42:00Z',
      lastUpdatedAt: '2026-12-02T11:05:00Z',
      currency: 'ZAR',
      subtotalPrice: 1799.0,
      shippingPrice: 0.0,
      taxPrice: 234.65,
      totalPrice: 1799.0,
      paymentStatus: 'PAID',
      fulfillmentStatus: 'IN_TRANSIT',
      lineItems: [
        {
          id: 'li-10495-1',
          title: 'Jeep Wrangler Heritage Leather Boots',
          variantTitle: 'Tan / UK 9',
          sku: 'JP-BT-TAN-9',
          quantity: 1,
          unitPrice: 1799.0,
          lineTotal: 1799.0,
        },
      ],
    },
  },
  {
    checkoutEmail: 'anele.dlamini@example.co.za',
    scenarioLabel: 'Warehouse picking queue, no returns',
    internalNotes: 'Standard dispatch',
    internalTags: ['awaiting-pick'],
    fraudRiskLevel: 'LOW',
    order: {
      orderNumber: '#JA-10510',
      createdAt: '2026-12-04T08:05:00Z',
      lastUpdatedAt: '2026-12-04T08:15:00Z',
      currency: 'ZAR',
      subtotalPrice: 1299.0,
      shippingPrice: 95.0,
      taxPrice: 181.83,
      totalPrice: 1394.0,
      paymentStatus: 'PAID',
      fulfillmentStatus: 'UNFULFILLED',
      lineItems: [
        {
          id: 'li-10510-1',
          title: 'Jeep Canyon Cargo Utility Pants',
          variantTitle: 'Khaki / 32',
          sku: 'JP-PT-KHK-32',
          quantity: 1,
          unitPrice: 1299.0,
          lineTotal: 1299.0,
        },
      ],
    },
  },
];

export function normalizeOrderNumber(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/^#/, '');
  if (!cleaned) return '';
  if (/^\d+$/.test(cleaned)) {
    return `#JA-${cleaned}`;
  }
  return `#${cleaned}`;
}

export function stripOrderHash(raw: string): string {
  return raw.trim().toUpperCase().replace(/^#/, '');
}

export class MockOrderSummaryProvider implements CustomerOrderProvider {
  public readonly mode = 'mock' as const;

  public async matchOrderAndEmail(
    rawOrderNumber: string,
    rawEmail: string
  ): Promise<VerifiedMatchRecord | null> {
    const normalizedOrder = normalizeOrderNumber(rawOrderNumber);
    const normalizedEmail = rawEmail.trim().toLowerCase();
    if (!normalizedOrder || !normalizedEmail) return null;

    const match = MOCK_ORDERS.find(
      (entry) =>
        entry.order.orderNumber.toUpperCase() === normalizedOrder &&
        entry.checkoutEmail.toLowerCase() === normalizedEmail
    );

    if (!match) return null;
    return {
      orderNumber: match.order.orderNumber,
      storedEmail: match.checkoutEmail,
    };
  }

  public async getVerifiedOrderSummarySection(
    verifiedOrderNumber: string
  ): Promise<OrderSummarySectionResult> {
    const normalized = normalizeOrderNumber(verifiedOrderNumber);
    const match = MOCK_ORDERS.find(
      (entry) => entry.order.orderNumber.toUpperCase() === normalized
    );

    if (!match) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        message: 'Order summary could not be loaded.',
        status: 404,
      };
    }

    return {
      ok: true,
      section: {
        meta: {
          sourceName: 'Order Summary',
          status: 'available',
          lastUpdatedAt: match.order.lastUpdatedAt,
          servedFromCache: false,
          statusMessage: 'Simulated Jeep Apparel order record (demo mode).',
          demoMode: true,
        },
        data: {
          orderNumber: match.order.orderNumber,
          createdAt: match.order.createdAt,
          currency: match.order.currency,
          subtotalPrice: match.order.subtotalPrice,
          shippingPrice: match.order.shippingPrice,
          taxPrice: match.order.taxPrice,
          totalPrice: match.order.totalPrice,
          paymentStatus: match.order.paymentStatus,
          fulfillmentStatus: match.order.fulfillmentStatus,
          lineItems: structuredClone(match.order.lineItems),
        },
      },
    };
  }

  public listDemoScenarios(): DemoOrderScenarioHint[] {
    return MOCK_ORDERS.map((entry) => ({
      orderNumber: entry.order.orderNumber,
      checkoutEmail: entry.checkoutEmail,
      scenarioLabel: entry.scenarioLabel,
    }));
  }
}
