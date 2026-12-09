export type FinancialStatus =
  | 'PAID'
  | 'PENDING'
  | 'PARTIALLY_REFUNDED'
  | 'REFUNDED'
  | 'AUTHORIZED'
  | 'VOIDED';

export type FulfillmentStatus =
  | 'FULFILLED'
  | 'PARTIALLY_FULFILLED'
  | 'IN_TRANSIT'
  | 'OUT_FOR_DELIVERY'
  | 'AWAITING_COLLECTION'
  | 'UNFULFILLED'
  | 'DELIVERED'
  | 'EXCEPTION';

export type SectionAvailabilityStatus = 'available' | 'empty' | 'unavailable' | 'stale';

export type CustomerQueryIntent =
  | 'order_status'
  | 'track_delivery'
  | 'check_return'
  | 'check_refund'
  | 'missing_item'
  | 'damaged_item'
  | 'wrong_item'
  | 'cannot_submit_return';

export interface SectionMetadataDTO {
  sourceName: 'Order Summary' | 'ParcelNinja' | 'ReturnGO' | 'Freshdesk' | 'Warehouse Notices' | 'Shopify';
  status: SectionAvailabilityStatus;
  lastUpdatedAt: string | null;
  servedFromCache: boolean;
  statusMessage: string | null;
  demoMode: boolean;
}

export interface CustomerOrderLineItemDTO {
  id: string;
  title: string;
  variantTitle: string;
  sku: string;
  shortSku?: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface CustomerOrderSummarySectionDTO {
  meta: SectionMetadataDTO;
  data: {
    orderNumber: string;
    createdAt: string;
    currency: string;
    subtotalPrice: number;
    shippingPrice: number;
    taxPrice: number;
    totalPrice: number;
    paymentStatus: FinancialStatus;
    fulfillmentStatus: FulfillmentStatus;
    lineItems: CustomerOrderLineItemDTO[];
  } | null;
}

export interface CustomerShopifyProductDTO {
  title: string;
  variantTitle: string | null;
  sku: string | null;
  quantity: number;
  imageUrl: string | null;
  imageAltText: string | null;
}

export interface CustomerShopifyOrderSectionDTO {
  meta: SectionMetadataDTO;
  data: {
    orderName: string;
    createdAt: string | null;
    customerName?: string | null;
    contactNumber?: string | null;
    products: CustomerShopifyProductDTO[];
    hasNextPage: boolean;
  } | null;
}

export interface CustomerShipmentEventDTO {
  id: string;
  timestamp: string;
  statusLabel: string;
  location: string | null;
}

export interface CustomerShipmentItemDTO {
  title: string;
  sku: string;
  shortSku?: string;
  quantity: number;
}

export interface CustomerShipmentDTO {
  shipmentReference: string;
  warehouseStage: string;
  shipmentStatus:
    | 'PROCESSING'
    | 'AWAITING_COURIER'
    | 'IN_TRANSIT'
    | 'OUT_FOR_DELIVERY'
    | 'DELIVERED'
    | 'EXCEPTION';
  courierName: string;
  trackingNumber: string | null;
  trackingUrl: string | null;
  deliveryEstimate: string | null;
  lastUpdatedAt: string;
  items: CustomerShipmentItemDTO[];
  events: CustomerShipmentEventDTO[];
}

export interface CustomerParcelNinjaSectionDTO {
  meta: SectionMetadataDTO;
  channelIdNotFound?: boolean;
  customerName?: string | null;
  contactNumber?: string | null;
  orderCreatedAtIso?: string | null;
  shipments: CustomerShipmentDTO[];
}

export interface CustomerReturnedItemDTO {
  title: string;
  sku: string;
  quantity: number;
  returnReason: string;
}

export interface CustomerReturnDTO {
  rmaNumber: string;
  returnStatus: string;
  resolutionType: string;
  customerResolutionSummary: string;
  refundNote: string;
  trackingNumber: string | null;
  createdAt: string;
  lastUpdatedAt: string;
  items: CustomerReturnedItemDTO[];
}

export interface CustomerReturnGoSectionDTO {
  meta: SectionMetadataDTO;
  returns: CustomerReturnDTO[];
}

export interface CustomerMissingItemNoticeDTO {
  shipmentReference: string;
  sku: string;
  shortSku?: string;
  itemTitle: string;
  quantity: number | null;
  noticeSummary: string;
  reportedAt: string | null;
}

export interface CustomerFulfilmentDelayNoticeDTO {
  alertDate: string;
  alertTimestampIso: string | null;
  statusLabel: 'UNFULFILLED';
  summary: string;
  suppressedByFulfilment: boolean;
  paidDateIso?: string | null;
  paidDateLabel?: string | null;
  workingDaysElapsed?: number | null;
  moreThanThreeWorkingDays?: boolean;
}

export interface CustomerWarehouseNoticesSectionDTO {
  meta: SectionMetadataDTO;
  missingItems: CustomerMissingItemNoticeDTO[];
  fulfilmentDelay: CustomerFulfilmentDelayNoticeDTO | null;
  needsReview: boolean;
  missingItemsCheckStatus?: 'available' | 'empty' | 'unavailable';
  missingItemsCheckMessage?: string | null;
  fulfilmentDelayCheckStatus?: 'available' | 'empty' | 'unavailable' | 'stale';
  fulfilmentDelayCheckMessage?: string | null;
}

export interface CustomerShipmentNoticeDTO {
  ticketReference: string;
  groupName: 'eComplete Customer Service Team';
  shipmentReference: string;
  partialDeliveryDetected: boolean;
  unavailableSkus: string[];
  customerSafeSummary: string;
  lastUpdatedAt: string;
}

export interface CustomerFreshdeskNoticeSectionDTO {
  meta: SectionMetadataDTO;
  notices: CustomerShipmentNoticeDTO[];
}

export interface CustomerSupportReplyDTO {
  status: 'ticket_found' | 'no_ticket' | 'unavailable';
  ticketNumber: string | null;
  supportEmail: string | null;
  mailtoHref: string;
}

export interface MissingItemCheckResultDTO {
  orderNumber: string;
  selectedSku: string;
  selectedItemTitle: string;
  shipmentReferences: string[];
  confirmedMissing: boolean;
  matchedQuantity: number | null;
  sourceUnavailable: boolean;
  needsReview: boolean;
  refundStatus: 'NOT_YET_REFUNDED' | 'PARTIALLY_REFUNDED' | 'REFUNDED' | 'UNKNOWN';
  recommendedAction: 'MISSING_CONFIRMED' | 'NEEDS_REVIEW' | 'NO_SHORTAGE_NOTICE' | 'UNAVAILABLE';
  matchedNoticeSummary: string | null;
  checkedAtIso: string;
}

export interface CustomerCombinedOrderDTO {
  orderNumber: string;
  demoMode: boolean;
  demoNotice: string | null;
  customerDetails?: {
    customerName: string | null;
    contactNumber: string | null;
  };
  supportReply: CustomerSupportReplyDTO;
  orderSummary: CustomerOrderSummarySectionDTO;
  shopifyOrder?: CustomerShopifyOrderSectionDTO;
  parcelNinja: CustomerParcelNinjaSectionDTO;
  returnGo: CustomerReturnGoSectionDTO;
  warehouseNotices: CustomerWarehouseNoticesSectionDTO;
  freshdeskNotices: CustomerFreshdeskNoticeSectionDTO;
}

export interface ViewOrderRequestPayload {
  orderNumber: string;
  email: string;
}

export interface ViewOrderResponseDTO {
  authenticated: boolean;
  orderNumber: string;
  expiresAtIso: string;
  sessionToken: string;
  order: CustomerCombinedOrderDTO;
}

export interface DemoOrderScenarioHint {
  orderNumber: string;
  checkoutEmail: string;
  scenarioLabel: string;
}

export interface ReadinessCheckItem {
  id: string;
  category:
    | 'backend'
    | 'verification'
    | 'rate_limiting'
    | 'returngo'
    | 'parcelninja'
    | 'shopify'
    | 'warehouse_notices'
    | 'freshdesk'
    | 'network';
  label: string;
  status: 'configured' | 'simulated' | 'missing' | 'held';
  detail: string;
  requiredForLive: boolean;
}

export interface CustomerPortalReadinessReport {
  brand: 'Jeep Apparel';
  storefrontDomain: string;
  overallMode: 'mock' | 'live_blocked' | 'live';
  liveCustomerAccessEnabled: boolean;
  integrationModes: {
    returnGo: 'mock' | 'live';
    parcelNinja: 'mock' | 'live';
    warehouseNotices: 'configured' | 'unconfigured';
    freshdeskNotices: 'unconfigured' | 'live';
  };
  gcpProjectId: string;
  gcpProjectNumber: string;
  warehouseSheetId: string;
  supportMailtoHref?: string;
  checks: ReadinessCheckItem[];
  missingSummary: string[];
  liveProbe?: {
    parcelNinja?: Record<string, unknown>;
    returnGo?: Record<string, unknown>;
    shopifyMcp?: Record<string, unknown>;
  };
}
