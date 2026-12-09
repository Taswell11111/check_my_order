import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Calendar,
  Check,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  Mail,
  Package,
  Phone,
  RotateCcw,
  Truck,
  User,
  X,
} from 'lucide-react';
import type {
  CustomerCombinedOrderDTO,
  CustomerQueryIntent,
  CustomerReturnDTO,
  CustomerShipmentDTO,
  FinancialStatus,
  FulfillmentStatus,
  MissingItemCheckResultDTO,
} from '../types/portal.ts';
import {
  buildFollowUpTicketMailtoHref,
  buildReplyDirectlyMailtoHref,
  buildShipmentReviewMailtoHref,
} from '../utils/supportMailto.ts';

interface CustomerOrderViewProps {
  order: CustomerCombinedOrderDTO;
  sessionToken: string;
  onSignOut: () => void;
  onRetryOrderLoad?: () => Promise<void>;
}

const RETURNS_PORTAL_URL = 'https://www.jeepapparel.co.za/a/returns';

const CANNOT_SUBMIT_RETURN_REASONS = [
  'Order number or email not recognised on the returns portal',
  'Item is marked ineligible or greyed out',
  'Return reason option is missing or incorrect',
  'Error message or page failing to load on the returns portal',
  'Other issue on the returns portal',
] as const;

const QUERY_OPTIONS: Array<{
  id: CustomerQueryIntent;
  label: string;
  screenTitle: string;
}> = [
  { id: 'track_delivery', label: 'Order Tracking', screenTitle: 'Order Tracking' },
  { id: 'check_return', label: 'Return Updates', screenTitle: 'Return Updates' },
  { id: 'missing_item', label: 'Report missing item', screenTitle: 'Report missing item' },
  {
    id: 'damaged_item',
    label: 'Report damaged/incorrect item',
    screenTitle: 'Report damaged/incorrect item',
  },
  {
    id: 'cannot_submit_return',
    label: 'I cannot submit a return request',
    screenTitle: 'I cannot submit a return request',
  },
];

const FINANCIAL_LABELS: Record<FinancialStatus, string> = {
  PAID: 'Paid',
  PENDING: 'Payment pending',
  PARTIALLY_REFUNDED: 'Partially refunded',
  REFUNDED: 'Refunded',
  AUTHORIZED: 'Authorised',
  VOIDED: 'Voided',
};

const FULFILLMENT_LABELS: Record<FulfillmentStatus, string> = {
  FULFILLED: 'Fulfilled',
  PARTIALLY_FULFILLED: 'Partially fulfilled (split parcels)',
  IN_TRANSIT: 'In transit',
  OUT_FOR_DELIVERY: 'Out for delivery',
  AWAITING_COLLECTION: 'Awaiting collection',
  UNFULFILLED: 'Preparing dispatch',
  DELIVERED: 'Delivered',
  EXCEPTION: 'COURIER_DELIVERY_UNSUCCESSFUL',
};

const SHIPMENT_STATUS_LABELS: Record<CustomerShipmentDTO['shipmentStatus'], string> = {
  PROCESSING: 'Being prepared at warehouse',
  AWAITING_COURIER: 'Ready for courier collection',
  IN_TRANSIT: 'In transit with courier',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  EXCEPTION: 'COURIER_DELIVERY_UNSUCCESSFUL',
};

function formatMoney(currency: string, amount: number): string {
  return `${currency} ${amount.toLocaleString('en-ZA', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDateTimeSast(iso: string | null): string {
  if (!iso) return 'Unavailable';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toLocaleString('en-ZA', {
    timeZone: 'Africa/Johannesburg',
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })} SAST`;
}

function formatOrderDateSast(iso: string | null): string {
  if (!iso) return 'Unavailable';
  const trimmed = String(iso).trim();
  if (!trimmed) return 'Unavailable';
  const compact = trimmed.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.\d+)?$/);
  const normalized = compact
    ? `${compact[1]}-${compact[2]}-${compact[3]}T${compact[4]}:${compact[5]}:${compact[6]}Z`
    : trimmed;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return trimmed;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Johannesburg',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  }).formatToParts(d);
  const day = parts.find((p) => p.type === 'day')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const year = parts.find((p) => p.type === 'year')?.value;
  return day && month && year ? `${day} ${month} ${year}` : trimmed;
}

function formatShopifyOrderDateSast(iso: string | null): string {
  if (!iso) return 'Order date unavailable';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'Africa/Johannesburg',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(d);
}

function formatDisplaySku(sku: string, shortSku?: string): string {
  if (shortSku && shortSku.trim()) {
    return shortSku.trim();
  }
  const trimmed = (sku || '').trim();
  const match = trimmed.match(/^[A-Z]\d{2,4}-([A-Z0-9-]{3,})$/i);
  return match ? match[1] : trimmed;
}

function safeSupportMailto(href: string | undefined): string {
  if (!href) return 'mailto:?subject=Jeep%20Apparel%20Order%20Support';
  return href.toLowerCase().startsWith('mailto:')
    ? href
    : 'mailto:?subject=Jeep%20Apparel%20Order%20Support';
}

function safeHttpsTrackingUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function normalizeDisplayContactValue(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('@')) return null;
  if (/^(unavailable|n\/a|none|null|undefined|-+)$/i.test(trimmed)) return null;
  return trimmed;
}

function deriveDeliveryStep(order: CustomerCombinedOrderDTO): 0 | 1 | 2 {
  const shipments = order.parcelNinja.shipments;
  if (shipments.length > 0) {
    if (shipments.every((s) => s.shipmentStatus === 'DELIVERED')) return 2;
    if (
      shipments.some((s) =>
        ['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED', 'EXCEPTION'].includes(s.shipmentStatus)
      )
    ) {
      return 1;
    }
    return 0;
  }
  const f = order.orderSummary.data?.fulfillmentStatus;
  if (f === 'DELIVERED') return 2;
  if (
    f === 'IN_TRANSIT' ||
    f === 'OUT_FOR_DELIVERY' ||
    f === 'FULFILLED' ||
    f === 'PARTIALLY_FULFILLED'
  ) {
    return 1;
  }
  return 0;
}

function deriveReturnStep(rma: CustomerReturnDTO, paymentStatus?: FinancialStatus): 0 | 1 | 2 | 3 {
  if (paymentStatus === 'REFUNDED' || paymentStatus === 'PARTIALLY_REFUNDED') return 3;
  const s = rma.returnStatus.toLowerCase();
  if (/credited|done|completed|resolved/.test(s)) return 3;
  if (/received|validated/.test(s)) return 2;
  if (/collection|transit|approved/.test(s)) return 1;
  return 0;
}

type BannerTone = 'ok' | 'warn' | 'danger' | 'info';

const TONE_CLASSES: Record<BannerTone, string> = {
  ok: 'bg-emerald-50 border-emerald-200 text-emerald-950',
  warn: 'bg-amber-50 border-amber-300 text-amber-950',
  danger: 'bg-red-50 border-red-200 text-red-950',
  info: 'bg-[#F3F5F0] border-[#D8DFD0] text-zinc-900',
};

export function CustomerOrderView({
  order,
  sessionToken,
  onSignOut,
  onRetryOrderLoad,
}: CustomerOrderViewProps) {
  const [selectedIntent, setSelectedIntent] = useState<CustomerQueryIntent | null>(null);
  const [customerNotes, setCustomerNotes] = useState('');
  const [copiedSummary, setCopiedSummary] = useState(false);
  const [trackingModalShipment, setTrackingModalShipment] = useState<CustomerShipmentDTO | null>(
    null
  );

  const [selectedMissingSku, setSelectedMissingSku] = useState<string | null>(null);
  const [selectedMissingTitle, setSelectedMissingTitle] = useState<string>('');
  const [checkingMissingItem, setCheckingMissingItem] = useState(false);
  const [missingCheckResult, setMissingCheckResult] = useState<MissingItemCheckResultDTO | null>(
    null
  );
  const [missingCheckError, setMissingCheckError] = useState<string | null>(null);

  const [damagedModalItem, setDamagedModalItem] = useState<{
    title: string;
    sku: string;
    variantTitle: string;
  } | null>(null);
  const [cannotSubmitModalOpen, setCannotSubmitModalOpen] = useState(false);
  const [cannotSubmitReason, setCannotSubmitReason] = useState<string>(
    CANNOT_SUBMIT_RETURN_REASONS[0]
  );
  const [cannotSubmitDetails, setCannotSubmitDetails] = useState('');
  const [copiedReturnIssue, setCopiedReturnIssue] = useState(false);

  const [feedbackModalOpen, setFeedbackModalOpen] = useState(false);
  const [feedbackNotes, setFeedbackNotes] = useState('');
  const [copiedFeedback, setCopiedFeedback] = useState(false);
  const [failedShopifyImages, setFailedShopifyImages] = useState<Record<number, boolean>>({});
  const [retryingOrderLoad, setRetryingOrderLoad] = useState(false);
  const [retryOrderError, setRetryOrderError] = useState<string | null>(null);

  const shipments = order.parcelNinja.shipments;
  const returnsList = order.returnGo.returns;
  const orderSummaryData = order.orderSummary.data;
  const shopifyOrder = order.shopifyOrder;
  const warehouseNotices = order.warehouseNotices;
  const missingItemNotices = warehouseNotices.missingItems;
  const fulfilmentDelay = warehouseNotices.fulfilmentDelay;
  const warehouseUnavailable = warehouseNotices.meta.status === 'unavailable';

  const resolvedCustomerName = normalizeDisplayContactValue(
    order.customerDetails?.customerName ??
      order.parcelNinja.customerName ??
      shopifyOrder?.data?.customerName
  );
  const resolvedContactNumber = normalizeDisplayContactValue(
    order.customerDetails?.contactNumber ??
      order.parcelNinja.contactNumber ??
      shopifyOrder?.data?.contactNumber
  );

  const hasCourierException = shipments.some((s) => s.shipmentStatus === 'EXCEPTION');
  const hasParcelNinjaNoOutbound =
    order.parcelNinja.meta.status === 'empty' && shipments.length === 0;
  const hasParcelNinjaException =
    order.parcelNinja.meta.status === 'available' && hasCourierException;
  const shouldShowShipmentReviewNote =
    hasParcelNinjaNoOutbound || hasParcelNinjaException;
  const shipmentReviewMailtoHref = buildShipmentReviewMailtoHref({
    supportEmail: order.supportReply.supportEmail,
    fallbackMailtoHref: order.supportReply.mailtoHref,
    orderNumber: order.orderNumber,
  });
  const deliveryStep = deriveDeliveryStep(order);
  const trackableShipments = shipments.filter((s) =>
    Boolean(s.trackingNumber || s.trackingUrl || s.events.length)
  );

  const selectableOrderItems = useMemo(() => {
    if (shopifyOrder?.data && shopifyOrder.data.products.length > 0) {
      return shopifyOrder.data.products.map((item, idx) => ({
        key: `${item.sku || item.title}-${idx}`,
        title: item.title,
        variantTitle: item.variantTitle || '',
        sku: item.sku || item.title,
        shortSku: item.sku || undefined,
        quantity: item.quantity,
        lineTotal: null as number | null,
      }));
    }
    if (orderSummaryData && orderSummaryData.lineItems.length > 0) {
      return orderSummaryData.lineItems.map((item) => ({
        key: item.id,
        title: item.title,
        variantTitle: item.variantTitle,
        sku: item.sku || item.id,
        shortSku: item.shortSku,
        quantity: item.quantity,
        lineTotal: item.lineTotal,
      }));
    }
    const seen = new Set<string>();
    const fromShipments: Array<{
      key: string;
      title: string;
      variantTitle: string;
      sku: string;
      shortSku?: string;
      quantity: number;
      lineTotal: number | null;
    }> = [];
    for (const s of shipments) {
      for (const item of s.items) {
        const k = `${s.shipmentReference}:${item.sku}`;
        if (seen.has(k)) continue;
        seen.add(k);
        fromShipments.push({
          key: k,
          title: item.title,
          variantTitle: '',
          sku: item.sku,
          shortSku: item.shortSku,
          quantity: item.quantity,
          lineTotal: null,
        });
      }
    }
    return fromShipments;
  }, [shopifyOrder, orderSummaryData, shipments]);

  const itemSummaryText = useMemo(() => {
    if (selectableOrderItems.length > 0) {
      return selectableOrderItems.map((i) => i.title).join(', ');
    }
    return `Order ${order.orderNumber}`;
  }, [selectableOrderItems, order.orderNumber]);

  const activeOption = QUERY_OPTIONS.find((q) => q.id === selectedIntent) || null;

  async function handleCheckMissingItem() {
    if (!selectedMissingSku) {
      setMissingCheckError('Please select which item is missing first.');
      return;
    }
    setCheckingMissingItem(true);
    setMissingCheckError(null);
    try {
      const res = await fetch('/api/orders/current/missing-item-check', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({
          sku: selectedMissingSku,
          itemTitle: selectedMissingTitle,
        }),
      });
      const data = (await res.json()) as MissingItemCheckResultDTO & { error?: string };
      if (!res.ok) {
        setMissingCheckError(data.error || 'Could not check warehouse notices right now.');
        setMissingCheckResult(null);
        return;
      }
      setMissingCheckResult(data);
    } catch {
      setMissingCheckError('Connection error while checking your missing item. Please try again.');
      setMissingCheckResult(null);
    } finally {
      setCheckingMissingItem(false);
    }
  }

  async function handleRetryOrderItems() {
    if (!onRetryOrderLoad) return;
    setRetryingOrderLoad(true);
    setRetryOrderError(null);
    try {
      await onRetryOrderLoad();
    } catch {
      setRetryOrderError(
        'We still could not load your order details right now. Please try again shortly.'
      );
    } finally {
      setRetryingOrderLoad(false);
    }
  }

  function buildAnswer(intent: CustomerQueryIntent): {
    tone: BannerTone;
    headline: string;
    latestUpdate: string;
    lastUpdated: string | null;
    steps: string[] | null;
    currentStep: number;
    issueStep: boolean;
    nextText: string;
    needsCloserLook: boolean;
    closerLookReason: string | null;
    primaryRma?: CustomerReturnDTO;
    trackingUrl?: string;
  } {
    const deliveryUnavailable = order.parcelNinja.meta.status === 'unavailable';
    const returnsUnavailable = order.returnGo.meta.status === 'unavailable';

    if (intent === 'missing_item') {
      if (missingCheckResult) {
        const shpLabel =
          missingCheckResult.shipmentReferences.length > 0
            ? missingCheckResult.shipmentReferences.join(', ')
            : 'No shipment reference found';

        if (missingCheckResult.confirmedMissing) {
          const qtyPrefix =
            missingCheckResult.matchedQuantity !== null
              ? `${missingCheckResult.matchedQuantity} × `
              : '';
          const displaySku = formatDisplaySku(missingCheckResult.selectedSku);
          return {
            tone: 'warn',
            headline: 'Missing item notice confirmed',
            latestUpdate: `${qtyPrefix}${missingCheckResult.selectedItemTitle} (${displaySku}) · ${shpLabel}`,
            lastUpdated: missingCheckResult.checkedAtIso,
            steps: null,
            currentStep: 0,
            issueStep: true,
            nextText:
              'This item has a confirmed warehouse shortage notice linked to your shipment. Our support team can assist with next steps via your support email.',
            needsCloserLook: true,
            closerLookReason: `Confirmed missing item: ${qtyPrefix}${displaySku} on ${shpLabel}.`,
          };
        }

        if (missingCheckResult.sourceUnavailable || missingCheckResult.needsReview) {
          const displaySku = formatDisplaySku(missingCheckResult.selectedSku);
          return {
            tone: 'warn',
            headline: missingCheckResult.sourceUnavailable
              ? "We couldn't check warehouse notices right now."
              : 'Missing-item check requires support review',
            latestUpdate: missingCheckResult.sourceUnavailable
              ? "We couldn't check warehouse notices right now."
              : `Notice data for ${displaySku} requires review (${shpLabel}).`,
            lastUpdated: missingCheckResult.checkedAtIso,
            steps: null,
            currentStep: 0,
            issueStep: true,
            nextText:
              'Reply to your support email so our team can review your parcel.',
            needsCloserLook: true,
            closerLookReason: `Missing item review requested for ${missingCheckResult.selectedItemTitle} (${displaySku}); shipment(s): ${shpLabel}.`,
          };
        }

        const displaySku = formatDisplaySku(missingCheckResult.selectedSku);
        return {
          tone: 'info',
          headline: 'No shortage notice found for this item',
          latestUpdate: `${displaySku} checked against ${shpLabel}`,
          lastUpdated: missingCheckResult.checkedAtIso,
          steps: null,
          currentStep: 0,
          issueStep: true,
          nextText:
            'No warehouse shortage notice matched this SKU on your shipment. If the item did not arrive in your parcel, reply to your support email so our team can investigate.',
          needsCloserLook: true,
          closerLookReason: `Missing item reported for ${missingCheckResult.selectedItemTitle} (${displaySku}) on ${shpLabel}.`,
        };
      }

      if (missingItemNotices.length > 0) {
        const firstNotice = missingItemNotices[0];
        const firstQtyPrefix = firstNotice.quantity !== null ? `${firstNotice.quantity} × ` : '';
        return {
          tone: 'warn',
          headline: 'Missing item notice on file',
          latestUpdate: `${firstQtyPrefix}${formatDisplaySku(firstNotice.sku, firstNotice.shortSku)} · ${firstNotice.shipmentReference}`,
          lastUpdated: firstNotice.reportedAt || order.parcelNinja.meta.lastUpdatedAt,
          steps: null,
          currentStep: 0,
          issueStep: true,
          nextText:
            'Select an item below to check it directly against your verified shipment notices.',
          needsCloserLook: false,
          closerLookReason: null,
        };
      }

      const missingTabUnavailable =
        warehouseNotices.missingItemsCheckStatus === 'unavailable' ||
        (!warehouseNotices.missingItemsCheckStatus && warehouseUnavailable);

      return {
        tone: missingTabUnavailable ? 'warn' : 'info',
        headline: 'Check a missing item',
        latestUpdate: `Select the missing item from order ${order.orderNumber} below`,
        lastUpdated: order.parcelNinja.meta.lastUpdatedAt,
        steps: null,
        currentStep: 0,
        issueStep: false,
        nextText: missingTabUnavailable
          ? "We couldn't check warehouse notices right now. You can still select an item or reply to your support email."
          : 'Select the item that did not arrive in your parcel to check against verified shipment notices.',
        needsCloserLook: false,
        closerLookReason: null,
      };
    }

    if (intent === 'damaged_item') {
      return {
        tone: 'danger',
        headline: 'Select the damaged or incorrect item',
        latestUpdate: `Order ${order.orderNumber} (${itemSummaryText})`,
        lastUpdated: order.parcelNinja.meta.lastUpdatedAt,
        steps: null,
        currentStep: 0,
        issueStep: true,
        nextText:
          'Select the item that arrived damaged or incorrect below to view return instructions for our online returns portal.',
        needsCloserLook: false,
        closerLookReason: null,
      };
    }

    if (intent === 'cannot_submit_return') {
      return {
        tone: 'warn',
        headline: 'Cannot submit return on the portal',
        latestUpdate: `Order ${order.orderNumber}`,
        lastUpdated: order.parcelNinja.meta.lastUpdatedAt,
        steps: null,
        currentStep: 0,
        issueStep: true,
        nextText:
          'Tell our team what issue you are experiencing when trying to submit a return on the online returns portal.',
        needsCloserLook: true,
        closerLookReason:
          cannotSubmitDetails.trim()
            ? `${cannotSubmitReason}: ${cannotSubmitDetails.trim()}`
            : cannotSubmitReason,
      };
    }

    if (intent === 'check_return') {
      if (returnsUnavailable && !orderSummaryData) {
        return {
          tone: 'warn',
          headline: 'Return and refund status cannot be retrieved right now',
          latestUpdate: 'Return updates are temporarily unavailable',
          lastUpdated: order.returnGo.meta.lastUpdatedAt,
          steps: null,
          currentStep: 0,
          issueStep: false,
          nextText:
            'Because return status could not be loaded right now, we cannot confirm your return or refund automatically. Please try again shortly or reply to your support email.',
          needsCloserLook: true,
          closerLookReason:
            'Return status could not be loaded right now. Include your return reference when replying to your support email.',
        };
      }

      if (returnsList.length === 0) {
        return {
          tone: 'info',
          headline: 'No return logged yet',
          latestUpdate: 'No return request found for this order',
          lastUpdated: order.returnGo.meta.lastUpdatedAt,
          steps: null,
          currentStep: 0,
          issueStep: false,
          nextText:
            'Refund records are not confirmed automatically without an active return record. If you still need to return an item or follow up on a refund, reply directly to your Jeep Apparel support email.',
          needsCloserLook: false,
          closerLookReason: null,
        };
      }

      const primaryRma = returnsList[0];
      const isRefunded =
        orderSummaryData?.paymentStatus === 'REFUNDED' ||
        orderSummaryData?.paymentStatus === 'PARTIALLY_REFUNDED';
      const receivedNotRefunded = Boolean(
        /received|validated|approved/i.test(primaryRma.returnStatus) &&
          orderSummaryData &&
          !isRefunded
      );

      const trackingRef = primaryRma.trackingNumber?.trim() || null;
      const trackingUrl = trackingRef
        ? `https://portal.thecourierguy.co.za/track?ref=${encodeURIComponent(trackingRef)}`
        : undefined;

      return {
        tone: isRefunded ? 'ok' : receivedNotRefunded ? 'warn' : 'ok',
        headline: `Return stage: ${primaryRma.returnStatus}`,
        latestUpdate: primaryRma.rmaNumber,
        lastUpdated: primaryRma.lastUpdatedAt,
        steps: ['Requested', 'Collection', 'Received', 'Completed'],
        currentStep: deriveReturnStep(primaryRma, orderSummaryData?.paymentStatus),
        issueStep: receivedNotRefunded,
        nextText: isRefunded
          ? 'Your order payment record confirms a refund was processed. Bank reflection times typically take 3–5 business days.'
          : receivedNotRefunded
            ? trackingRef
              ? `The courier will be in contact to collect the item(s) for return. Your return tracking reference is: ${trackingRef}.`
              : 'The courier will be in contact to collect the item(s) for return.'
            : `${primaryRma.refundNote} Once a refund is processed, bank reflection typically takes 3–5 business days.`,
        needsCloserLook: receivedNotRefunded,
        closerLookReason: receivedNotRefunded
          ? `RMA ${primaryRma.rmaNumber} is at stage "${primaryRma.returnStatus}".`
          : null,
        primaryRma,
        trackingUrl,
      };
    }

    // order_status / track_delivery
    if (deliveryUnavailable && !orderSummaryData) {
      return {
        tone: 'warn',
        headline: 'Status cannot currently be retrieved',
        latestUpdate: 'Courier tracking could not be retrieved right now',
        lastUpdated: null,
        steps: null,
        currentStep: 0,
        issueStep: false,
        nextText:
          'Unavailable tracking does not confirm delivery is on track. Please try again shortly or reply to your support email.',
        needsCloserLook: true,
        closerLookReason: 'Delivery tracking could not be loaded right now.',
      };
    }

    if (hasCourierException) {
      const exc = shipments.find((s) => s.shipmentStatus === 'EXCEPTION');
      const latestEv =
        exc?.events[0]?.statusLabel || exc?.warehouseStage || 'COURIER_DELIVERY_UNSUCCESSFUL';
      return {
        tone: 'danger',
        headline: 'COURIER_DELIVERY_UNSUCCESSFUL',
        latestUpdate: latestEv,
        lastUpdated: exc?.lastUpdatedAt || order.parcelNinja.meta.lastUpdatedAt,
        steps: ['Order confirmed', 'Shipped', 'Delivered'],
        currentStep: 1,
        issueStep: true,
        nextText:
          'The courier needs updated delivery or access instructions before they can re-attempt delivery.',
        needsCloserLook: true,
        closerLookReason: latestEv,
      };
    }

    if (shipments.length > 0) {
      const allDelivered = shipments.every((s) => s.shipmentStatus === 'DELIVERED');
      const latestShip = [...shipments].sort((a, b) =>
        a.lastUpdatedAt.localeCompare(b.lastUpdatedAt)
      )[shipments.length - 1];
      const latestEv = latestShip.events[0]?.statusLabel || latestShip.warehouseStage;

      const hasUsableTracking = shipments.some((s) =>
        Boolean(s.trackingNumber || s.trackingUrl)
      );
      return {
        tone: allDelivered ? 'ok' : fulfilmentDelay ? 'warn' : 'ok',
        headline: allDelivered
          ? 'Your order has been delivered'
          : shipments.length > 1
            ? `Your order is split across ${shipments.length} parcels`
            : latestShip.shipmentStatus === 'IN_TRANSIT' ||
                latestShip.shipmentStatus === 'OUT_FOR_DELIVERY'
              ? 'Your order is on its way'
              : SHIPMENT_STATUS_LABELS[latestShip.shipmentStatus],
        latestUpdate: latestEv,
        lastUpdated: latestShip.lastUpdatedAt,
        steps: ['Order confirmed', 'Shipped', 'Delivered'],
        currentStep: deliveryStep,
        issueStep: false,
        nextText: allDelivered
          ? 'Parcel delivery is confirmed. If an item did not arrive in your parcel, return to Order details or select "My item is missing".'
          : deliveryStep === 1
            ? 'Your parcel is moving through the courier network. Select TRACK DELIVERY above for courier tracking updates.'
            : hasUsableTracking
              ? 'Our warehouse is preparing your parcel for courier collection.'
              : 'Tracking isn’t available yet.',
        needsCloserLook: deliveryUnavailable || missingItemNotices.length > 0 || Boolean(fulfilmentDelay),
        closerLookReason:
          missingItemNotices.length > 0
            ? missingItemNotices.map((m) => m.noticeSummary).join('; ')
            : fulfilmentDelay
              ? fulfilmentDelay.summary
              : null,
      };
    }

    if (deliveryUnavailable) {
      return {
        tone: 'warn',
        headline: orderSummaryData
          ? FULFILLMENT_LABELS[orderSummaryData.fulfillmentStatus]
          : 'Tracking temporarily unavailable',
        latestUpdate: 'Courier tracking is temporarily unavailable',
        lastUpdated: order.orderSummary.meta.lastUpdatedAt || order.parcelNinja.meta.lastUpdatedAt,
        steps: ['Order confirmed', 'Shipped', 'Delivered'],
        currentStep: deliveryStep,
        issueStep: true,
        nextText:
          'We could not load live courier tracking right now. Please try again shortly or reply to your support email.',
        needsCloserLook: true,
        closerLookReason: 'Live courier tracking could not be retrieved right now.',
      };
    }

    return {
      tone: fulfilmentDelay ? 'warn' : 'info',
      headline: 'Tracking isn’t available yet.',
      latestUpdate: 'Tracking isn’t available yet.',
      lastUpdated:
        order.parcelNinja.meta.lastUpdatedAt ||
        order.shopifyOrder?.meta.lastUpdatedAt ||
        order.orderSummary.meta.lastUpdatedAt,
      steps: null,
      currentStep: 0,
      issueStep: false,
      nextText:
        'Your order items are listed above. Tracking isn’t available yet. If you have questions about your order, please reach out to our support team.',
      needsCloserLook: Boolean(fulfilmentDelay),
      closerLookReason: fulfilmentDelay ? fulfilmentDelay.summary : null,
    };
  }

  async function handleCopyEscalation(reason: string | null) {
    const lines = [
      `Order number: ${order.orderNumber}`,
      `Topic: ${activeOption?.label || 'Order enquiry'}`,
      reason ? `Issue details: ${reason}` : null,
      shipments.length === 0 ? 'Tracking status: Tracking isn’t available yet.' : null,
      missingItemNotices.length > 0
        ? `Missing item notice(s): ${missingItemNotices
            .map((m) => `${m.quantity !== null ? `${m.quantity} x ` : ''}${m.sku} (${m.shipmentReference})`)
            .join('; ')}`
        : null,
      shipments.length > 0
        ? `Parcel(s): ${shipments.map((s) => `${s.shipmentReference} (${s.warehouseStage})`).join('; ')}`
        : null,
      customerNotes.trim() ? `Customer notes: ${customerNotes.trim()}` : null,
    ].filter(Boolean);

    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopiedSummary(true);
      setTimeout(() => setCopiedSummary(false), 2500);
    } catch {
      // Clipboard unavailable
    }
  }

  function buildSupportEmailHref(reason?: string | null): string {
    const baseHref = safeSupportMailto(order.supportReply.mailtoHref);
    const extraNotes = [
      activeOption ? `Topic: ${activeOption.label}` : null,
      reason ? `Issue details: ${reason}` : null,
      missingItemNotices.length > 0
        ? `Missing item notice(s): ${missingItemNotices
            .map((m) => `${m.quantity !== null ? `${m.quantity} x ` : ''}${m.sku} (${m.shipmentReference})`)
            .join('; ')}`
        : null,
      customerNotes.trim() ? `Customer notes: ${customerNotes.trim()}` : null,
    ]
      .filter(Boolean)
      .join('\n');

    if (!extraNotes) return baseHref;
    const sep = baseHref.includes('body=') ? '%0A' : baseHref.includes('?') ? '&body=' : '?body=';
    return `${baseHref}${sep}${encodeURIComponent(extraNotes)}`;
  }

  function findMissingNoticeForShipmentItem(
    shipmentReference: string,
    sku: string,
    shortSku?: string
  ) {
    const targetRef = shipmentReference.trim().toUpperCase();
    const targetSku = sku.trim().toUpperCase();
    const targetShort = (shortSku || '').trim().toUpperCase();
    return (
      missingItemNotices.find((m) => {
        if (m.shipmentReference.trim().toUpperCase() !== targetRef) return false;
        const mSku = m.sku.trim().toUpperCase();
        const mShort = (m.shortSku || '').trim().toUpperCase();
        return (
          mSku === targetSku ||
          (Boolean(targetShort) && (mSku === targetShort || mShort === targetShort))
        );
      }) || null
    );
  }

  function buildReturnIssueEmailHref(): string {
    const baseHref = safeSupportMailto(order.supportReply.mailtoHref);
    const bodyLines = [
      `Order number: ${order.orderNumber}`,
      'Topic: Cannot submit return on online returns portal',
      `Problem experienced: ${cannotSubmitReason}`,
      cannotSubmitDetails.trim() ? `Additional details: ${cannotSubmitDetails.trim()}` : null,
      `Portal URL: ${RETURNS_PORTAL_URL}`,
    ]
      .filter(Boolean)
      .join('\n');
    const sep = baseHref.includes('body=') ? '%0A' : baseHref.includes('?') ? '&body=' : '?body=';
    return `${baseHref}${sep}${encodeURIComponent(bodyLines)}`;
  }

  async function handleCopyReturnIssue() {
    const text = [
      `Order number: ${order.orderNumber}`,
      'Topic: Cannot submit return on online returns portal',
      `Problem experienced: ${cannotSubmitReason}`,
      cannotSubmitDetails.trim() ? `Additional details: ${cannotSubmitDetails.trim()}` : null,
    ]
      .filter(Boolean)
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedReturnIssue(true);
      setTimeout(() => setCopiedReturnIssue(false), 2500);
    } catch {
      // Clipboard unavailable
    }
  }

  function buildFeedbackRequestEmailHref(): string {
    const baseHref = safeSupportMailto(order.supportReply.mailtoHref);
    const bodyLines = [
      `Order number: ${order.orderNumber}`,
      'Topic: Feedback request on UNFULFILLED order (over 3 working days since payment)',
      fulfilmentDelay?.paidDateLabel ? `Paid date: ${fulfilmentDelay.paidDateLabel}` : null,
      fulfilmentDelay?.workingDaysElapsed !== null &&
      fulfilmentDelay?.workingDaysElapsed !== undefined
        ? `Working days elapsed: ${fulfilmentDelay.workingDaysElapsed}`
        : null,
      fulfilmentDelay ? `Alert notice: ${fulfilmentDelay.summary}` : null,
      feedbackNotes.trim() ? `Customer notes: ${feedbackNotes.trim()}` : null,
    ]
      .filter(Boolean)
      .join('\n');
    const sep = baseHref.includes('body=') ? '%0A' : baseHref.includes('?') ? '&body=' : '?body=';
    return `${baseHref}${sep}${encodeURIComponent(bodyLines)}`;
  }

  async function handleCopyFeedbackRequest() {
    const text = [
      `Order number: ${order.orderNumber}`,
      'Topic: Feedback request on UNFULFILLED order (over 3 working days since payment)',
      fulfilmentDelay?.paidDateLabel ? `Paid date: ${fulfilmentDelay.paidDateLabel}` : null,
      fulfilmentDelay?.workingDaysElapsed !== null &&
      fulfilmentDelay?.workingDaysElapsed !== undefined
        ? `Working days elapsed: ${fulfilmentDelay.workingDaysElapsed}`
        : null,
      feedbackNotes.trim() ? `Customer notes: ${feedbackNotes.trim()}` : null,
    ]
      .filter(Boolean)
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedFeedback(true);
      setTimeout(() => setCopiedFeedback(false), 2500);
    } catch {
      // Clipboard unavailable
    }
  }

  function renderMissingAndDelayCards() {
    const hasConfirmedMissing = missingItemNotices.length > 0;
    const hasConfirmedDelay = Boolean(fulfilmentDelay && !fulfilmentDelay.suppressedByFulfilment);
    const missingCheckUnavailable =
      warehouseNotices.missingItemsCheckStatus === 'unavailable' ||
      (!warehouseNotices.missingItemsCheckStatus && warehouseUnavailable);
    const delayCheckUnavailableOrStale =
      warehouseNotices.fulfilmentDelayCheckStatus === 'unavailable' ||
      warehouseNotices.fulfilmentDelayCheckStatus === 'stale';

    if (
      !hasConfirmedMissing &&
      !hasConfirmedDelay &&
      !missingCheckUnavailable &&
      !delayCheckUnavailableOrStale
    ) {
      return null;
    }

    return (
      <>
        {hasConfirmedMissing && (
          <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-2.5">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wide text-amber-900">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              Missing item notice
            </div>
            <div className="space-y-2">
              {missingItemNotices.map((notice) => (
                <div
                  key={`${notice.shipmentReference}-${notice.sku}`}
                  className="rounded-lg border border-amber-200 bg-white p-3 text-xs space-y-1"
                >
                  <div className="font-semibold text-zinc-900">
                    {notice.quantity !== null ? `${notice.quantity} × ` : ''}
                    {notice.itemTitle}
                  </div>
                  <div className="font-mono text-zinc-700">
                    SKU: {formatDisplaySku(notice.sku, notice.shortSku)} · Shipment{' '}
                    {notice.shipmentReference}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {missingCheckUnavailable && (
          <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-950 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 text-amber-800" />
            <span>
              <strong>Missing item notices:</strong>{' '}
              {warehouseNotices.missingItemsCheckMessage ||
                "We couldn't check warehouse notices right now."}
            </span>
          </div>
        )}

        {fulfilmentDelay && !fulfilmentDelay.suppressedByFulfilment && (
          <div className="rounded-xl border-2 border-amber-400 bg-amber-50 p-4 space-y-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-bold uppercase tracking-wide text-amber-950">
                <Clock className="w-4 h-4 shrink-0" />
                Order noted to be UNFULFILLED
              </span>
              <span className="font-mono font-semibold text-amber-900">
                Alert {fulfilmentDelay.alertDate}
              </span>
            </div>
            <p className="text-zinc-900 font-medium leading-relaxed">
              This order is noted as <strong>UNFULFILLED</strong> in warehouse dispatch notices.
            </p>
            {fulfilmentDelay.moreThanThreeWorkingDays ? (
              <div className="space-y-2 pt-1">
                <p className="text-amber-950">
                  It has been{' '}
                  <strong>
                    {fulfilmentDelay.workingDaysElapsed} working days
                  </strong>{' '}
                  since payment
                  {fulfilmentDelay.paidDateLabel ? ` (${fulfilmentDelay.paidDateLabel})` : ''}.
                </p>
                <button
                  type="button"
                  onClick={() => setFeedbackModalOpen(true)}
                  className="w-full min-h-[42px] rounded-xl bg-[#3B4D2B] hover:bg-[#2C3B20] px-4 py-2.5 text-xs font-bold uppercase tracking-wide text-white transition-colors"
                >
                  Request feedback
                </button>
              </div>
            ) : fulfilmentDelay.paidDateLabel ? (
              <p className="rounded-lg border border-amber-200 bg-white px-3 py-2 text-amber-950 font-medium">
                Please check back after 3 working days from payment ({fulfilmentDelay.paidDateLabel}).
              </p>
            ) : null}
          </div>
        )}

        {delayCheckUnavailableOrStale && (
          <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-950 flex items-center gap-2">
            <Clock className="w-4 h-4 shrink-0 text-amber-800" />
            <span>
              <strong>Fulfilment delay notices:</strong>{' '}
              {warehouseNotices.fulfilmentDelayCheckMessage ||
                "We couldn't check warehouse notices right now."}
            </span>
          </div>
        )}
      </>
    );
  }

  function renderShipmentReviewNote() {
    return (
      <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-950 space-y-1.5">
        <div className="flex items-start gap-2 leading-relaxed">
          <Truck className="w-4 h-4 shrink-0 text-amber-800 mt-0.5" aria-hidden="true" />
          <span>
            There may be an exception affecting your shipment. Please{' '}
            {shipmentReviewMailtoHref ? (
              <a
                href={shipmentReviewMailtoHref}
                className="font-semibold text-[#3B4D2B] underline underline-offset-2 hover:text-[#2C3B20]"
              >
                contact our dedicated support team
              </a>
            ) : (
              <span className="font-semibold">contact our dedicated support team</span>
            )}{' '}
            so we can review your order and let you know the next steps.
          </span>
        </div>
        {!shipmentReviewMailtoHref && (
          <div className="pl-6 font-medium text-amber-900">
            Support email inbox is not configured for this portal yet.
          </div>
        )}
      </div>
    );
  }

  function renderShipmentUnavailableNote() {
    return (
      <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-950 space-y-1.5">
        <div className="flex items-start gap-2 leading-relaxed">
          <Truck className="w-4 h-4 shrink-0 text-amber-800 mt-0.5" aria-hidden="true" />
          <span>
            We couldn’t retrieve your shipment status. Please{' '}
            {shipmentReviewMailtoHref ? (
              <a
                href={shipmentReviewMailtoHref}
                className="font-semibold text-[#3B4D2B] underline underline-offset-2 hover:text-[#2C3B20]"
              >
                contact our dedicated support team
              </a>
            ) : (
              <span className="font-semibold">contact our dedicated support team</span>
            )}{' '}
            so we can check it for you.
          </span>
        </div>
        {!shipmentReviewMailtoHref && (
          <div className="pl-6 font-medium text-amber-900">
            Support email inbox is not configured for this portal yet.
          </div>
        )}
      </div>
    );
  }

  function renderShipmentCards() {
    if (order.parcelNinja.meta.status === 'unavailable') {
      return renderShipmentUnavailableNote();
    }
    if (hasParcelNinjaNoOutbound) {
      return renderShipmentReviewNote();
    }
    if (shipments.length === 0) {
      return (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-950 flex items-center gap-2">
          <Truck className="w-4 h-4 shrink-0 text-amber-800" />
          <span>Tracking isn’t available yet.</span>
        </div>
      );
    }

    return (
      <div className="space-y-3">
        {hasParcelNinjaException && renderShipmentReviewNote()}
        {shipments.map((shipment) => {
          const displayStage =
            shipment.shipmentStatus === 'EXCEPTION'
              ? /courier_delivery_unsuccessful/i.test(shipment.warehouseStage)
                ? shipment.warehouseStage
                : 'COURIER_DELIVERY_UNSUCCESSFUL'
              : shipment.warehouseStage;

          const statusBlockTone =
            shipment.shipmentStatus === 'EXCEPTION'
              ? 'border-red-300 bg-red-50 text-red-900'
              : shipment.shipmentStatus === 'DELIVERED'
                ? 'border-emerald-300 bg-emerald-50 text-emerald-950'
                : shipment.shipmentStatus === 'IN_TRANSIT' ||
                    shipment.shipmentStatus === 'OUT_FOR_DELIVERY'
                  ? 'border-[#3B4D2B]/35 bg-white text-[#2C3B20]'
                  : 'border-amber-300 bg-amber-50 text-amber-950';

          return (
            <div
              key={shipment.shipmentReference}
              className="rounded-xl border border-[#DCE2D4] bg-[#F3F5F0] p-4 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-sm font-bold text-zinc-900">
                  {shipment.shipmentReference}
                </span>
                <span className="text-xs text-zinc-600">
                  Updated:{' '}
                  <span className="font-mono text-zinc-800">
                    {formatDateTimeSast(shipment.lastUpdatedAt)}
                  </span>
                </span>
              </div>

              <div className={`rounded-xl border-2 px-3.5 py-2.5 ${statusBlockTone}`}>
                <div className="text-[10px] font-bold uppercase tracking-wider opacity-75">
                  Shipment status
                </div>
                <div className="mt-0.5 font-display text-lg sm:text-xl font-bold uppercase tracking-wide leading-tight">
                  {displayStage}
                </div>
              </div>

              {!shipment.trackingNumber && !shipment.trackingUrl && (
                <div className="text-xs text-zinc-600">Tracking isn’t available yet.</div>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  function renderShopifyOrderCard() {
    const products = shopifyOrder?.data?.products || [];
    const createdAt = shopifyOrder?.data?.createdAt || null;
    const hasNextPage = Boolean(shopifyOrder?.data?.hasNextPage);
    const isUnavailable = shopifyOrder?.meta.status === 'unavailable';
    const unavailableMessage =
      shopifyOrder?.meta.statusMessage || 'Product details are unavailable for this order.';

    if (products.length === 0 && !isUnavailable && !createdAt) {
      return null;
    }

    return (
      <div className="rounded-2xl border border-zinc-200 bg-white overflow-hidden">
        <div className="px-4 py-3 flex items-center gap-2.5 text-sm font-medium text-zinc-800">
          <Calendar className="w-4 h-4 text-zinc-600 shrink-0" aria-hidden="true" />
          <span>
            {isUnavailable && !createdAt
              ? 'Order items temporarily unavailable'
              : formatShopifyOrderDateSast(createdAt)}
          </span>
        </div>

        <div className="border-t border-zinc-200/80" />

        {products.length === 0 ? (
          isUnavailable ? (
            <div className="px-4 py-3.5 space-y-2.5 bg-amber-50/70">
              <div className="text-xs font-medium text-amber-950">
                {retryOrderError ||
                  shopifyOrder?.meta.statusMessage ||
                  'We could not load the items for this order right now.'}
              </div>
              {onRetryOrderLoad && (
                <button
                  type="button"
                  disabled={retryingOrderLoad}
                  onClick={handleRetryOrderItems}
                  className="inline-flex items-center justify-center min-h-[36px] rounded-lg border border-amber-400 bg-white px-3 py-1.5 text-xs font-semibold text-amber-950 hover:bg-amber-100 disabled:opacity-60 transition-colors"
                >
                  {retryingOrderLoad ? 'Retrying...' : 'Try loading items again'}
                </button>
              )}
            </div>
          ) : (
            <div className="px-4 py-3 text-xs text-zinc-600">{unavailableMessage}</div>
          )
        ) : (
          <div className="divide-y divide-zinc-100">
            {products.map((product, idx) => {
              const imgFailed = Boolean(failedShopifyImages[idx]);
              const showImg = Boolean(product.imageUrl && !imgFailed);
              return (
                <div
                  key={`${product.sku || product.title}-${idx}`}
                  className="px-4 py-3 flex items-center gap-3"
                >
                  <div className="w-12 h-12 rounded-lg border border-zinc-200 bg-zinc-50 flex items-center justify-center overflow-hidden shrink-0">
                    {showImg ? (
                      <img
                        src={product.imageUrl!}
                        alt={product.imageAltText || product.title}
                        className="w-full h-full object-contain"
                        onError={() =>
                          setFailedShopifyImages((prev) => ({
                            ...prev,
                            [idx]: true,
                          }))
                        }
                      />
                    ) : (
                      <Package className="w-5 h-5 text-zinc-400" aria-hidden="true" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-semibold text-zinc-900 leading-snug">
                      {product.title}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-zinc-600">
                      <span className="inline-flex items-center justify-center min-w-[24px] px-2 py-0.5 rounded-md bg-zinc-100 font-medium text-zinc-700 tabular-nums">
                        {product.quantity}
                      </span>
                      {product.sku && <span className="font-mono text-zinc-600">{product.sku}</span>}
                      {product.variantTitle && (
                        <span className="text-zinc-500">· {product.variantTitle}</span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {hasNextPage && (
          <div className="px-4 py-2 border-t border-zinc-100 bg-zinc-50 text-[11px] text-zinc-600">
            More items exist on this order.
          </div>
        )}
      </div>
    );
  }

  function renderFreshdeskTicketStatusBanner() {
    if (order.supportReply.status === 'ticket_found') {
      return (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-950 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Mail className="w-4 h-4 text-emerald-700 shrink-0" />
            <span className="font-semibold">
              Existing support ticket found
              {order.supportReply.ticketNumber ? ` (${order.supportReply.ticketNumber})` : ''}
            </span>
          </div>
          {order.supportReply.supportEmail && (
            <span className="font-mono text-[11px] text-emerald-800 truncate">
              {order.supportReply.supportEmail}
            </span>
          )}
        </div>
      );
    }

    if (order.supportReply.status === 'no_ticket') {
      return (
        <div className="rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-2.5 text-xs text-zinc-700 flex items-center gap-2">
          <Mail className="w-4 h-4 text-zinc-400 shrink-0" />
          <span>No existing support ticket found in Freshdesk for your email address.</span>
        </div>
      );
    }

    return (
      <div className="rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-2.5 text-xs text-zinc-600 flex items-center gap-2">
        <Mail className="w-4 h-4 text-zinc-400 shrink-0" />
        <span>Freshdesk support ticket search is temporarily unavailable right now.</span>
      </div>
    );
  }

  function renderModals() {
    return (
      <>
        {damagedModalItem && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="damaged-modal-title"
          >
            <div className="w-full max-w-md rounded-2xl bg-white border border-zinc-200 shadow-2xl overflow-hidden">
              <div className="px-5 py-4 border-b border-zinc-200 flex items-center justify-between gap-3">
                <h2 id="damaged-modal-title" className="text-base font-bold text-zinc-900">
                  Damaged or incorrect item notice
                </h2>
                <button
                  type="button"
                  onClick={() => setDamagedModalItem(null)}
                  className="min-h-[40px] min-w-[40px] rounded-lg flex items-center justify-center text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
                  aria-label="Close damaged or incorrect item notice"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="p-5 space-y-4 text-sm text-zinc-700 leading-relaxed">
                <p>
                  We sincerely apologise that <strong>{damagedModalItem.title}</strong> (
                  <span className="font-mono text-xs">
                    {formatDisplaySku(damagedModalItem.sku)}
                  </span>
                  ) arrived damaged or incorrect.
                </p>
                <div className="rounded-xl border border-[#DCE2D4] bg-[#F3F5F0] p-4 space-y-2.5">
                  <p className="text-xs font-semibold text-zinc-900">
                    Please submit a return request for this item using our online returns portal:
                  </p>
                  <a
                    href={RETURNS_PORTAL_URL}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="w-full min-h-[44px] rounded-xl bg-[#3B4D2B] hover:bg-[#2C3B20] px-4 py-2.5 text-xs font-bold uppercase tracking-wide text-white inline-flex items-center justify-center gap-2 transition-colors"
                  >
                    Open online returns portal
                    <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                  </a>
                  <p className="text-[11px] font-mono text-zinc-600 break-all text-center">
                    {RETURNS_PORTAL_URL}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setDamagedModalItem(null)}
                  className="w-full min-h-[42px] rounded-xl border border-zinc-300 text-xs font-bold text-zinc-700 hover:bg-zinc-50 transition-colors"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        )}

        {cannotSubmitModalOpen && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="cannot-submit-modal-title"
          >
            <div className="w-full max-w-md rounded-2xl bg-white border border-zinc-200 shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
              <div className="px-5 py-4 border-b border-zinc-200 flex items-center justify-between gap-3">
                <h2 id="cannot-submit-modal-title" className="text-base font-bold text-zinc-900">
                  I cannot submit a return request
                </h2>
                <button
                  type="button"
                  onClick={() => setCannotSubmitModalOpen(false)}
                  className="min-h-[40px] min-w-[40px] rounded-lg flex items-center justify-center text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
                  aria-label="Close cannot submit return dialog"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="p-5 overflow-y-auto space-y-4 text-sm">
                <p className="text-xs text-zinc-700 leading-relaxed">
                  Please indicate what problem you are experiencing when attempting to submit your
                  return at{' '}
                  <a
                    href={RETURNS_PORTAL_URL}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="font-semibold text-[#3B4D2B] underline underline-offset-2"
                  >
                    jeepapparel.co.za/a/returns
                  </a>
                  .
                </p>

                <div className="space-y-2">
                  <div className="text-xs font-bold text-zinc-800">Select the problem</div>
                  <div className="space-y-1.5">
                    {CANNOT_SUBMIT_RETURN_REASONS.map((reason) => {
                      const active = cannotSubmitReason === reason;
                      return (
                        <button
                          key={reason}
                          type="button"
                          onClick={() => setCannotSubmitReason(reason)}
                          className={`w-full rounded-xl border px-3 py-2.5 text-left text-xs font-medium flex items-center justify-between gap-2 transition-colors ${
                            active
                              ? 'border-[#3B4D2B] bg-[#F3F5F0] text-zinc-900 font-semibold'
                              : 'border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300'
                          }`}
                        >
                          <span>{reason}</span>
                          {active && <Check className="w-3.5 h-3.5 text-[#3B4D2B] shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="cannot-submit-details"
                    className="block text-xs font-bold text-zinc-800"
                  >
                    Describe the problem you experienced
                  </label>
                  <textarea
                    id="cannot-submit-details"
                    rows={3}
                    value={cannotSubmitDetails}
                    onChange={(e) => setCannotSubmitDetails(e.target.value)}
                    placeholder="Tell us any error message shown or which item could not be submitted..."
                    className="w-full rounded-xl border-[1.5px] border-zinc-300 bg-white px-3 py-2 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-[#3B4D2B] focus:outline-none"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <a
                    href={buildReturnIssueEmailHref()}
                    className="w-full min-h-[44px] rounded-xl bg-[#3B4D2B] hover:bg-[#2C3B20] px-4 py-2.5 text-xs font-bold uppercase tracking-wide text-white inline-flex items-center justify-center gap-2 transition-colors text-center"
                  >
                    <Mail className="w-3.5 h-3.5 shrink-0" />
                    Email support
                  </a>
                  <button
                    type="button"
                    onClick={handleCopyReturnIssue}
                    className="w-full min-h-[44px] rounded-xl border-[1.5px] border-[#3B4D2B] bg-white hover:bg-[#F3F5F0] px-4 py-2.5 text-xs font-bold uppercase tracking-wide text-[#3B4D2B] inline-flex items-center justify-center gap-2 transition-colors"
                  >
                    {copiedReturnIssue ? (
                      <>
                        <Check className="w-3.5 h-3.5 shrink-0" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5 shrink-0" />
                        Copy details
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {feedbackModalOpen && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="feedback-modal-title"
          >
            <div className="w-full max-w-md rounded-2xl bg-white border border-zinc-200 shadow-2xl overflow-hidden">
              <div className="px-5 py-4 border-b border-zinc-200 flex items-center justify-between gap-3">
                <h2 id="feedback-modal-title" className="text-base font-bold text-zinc-900">
                  Request fulfilment feedback
                </h2>
                <button
                  type="button"
                  onClick={() => setFeedbackModalOpen(false)}
                  className="min-h-[40px] min-w-[40px] rounded-lg flex items-center justify-center text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
                  aria-label="Close feedback request dialog"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="p-5 space-y-4 text-xs text-zinc-700 leading-relaxed">
                <p>
                  Order <strong className="font-mono">{order.orderNumber}</strong> is noted to be{' '}
                  <strong>UNFULFILLED</strong>
                  {fulfilmentDelay?.paidDateLabel
                    ? ` and was paid on ${fulfilmentDelay.paidDateLabel}`
                    : ''}
                  . Send a feedback request to our support team below.
                </p>
                <div className="space-y-1.5">
                  <label htmlFor="feedback-notes-input" className="block font-bold text-zinc-800">
                    Additional message (optional)
                  </label>
                  <textarea
                    id="feedback-notes-input"
                    rows={3}
                    value={feedbackNotes}
                    onChange={(e) => setFeedbackNotes(e.target.value)}
                    placeholder="Add any urgency or delivery notes..."
                    className="w-full rounded-xl border-[1.5px] border-zinc-300 bg-white px-3 py-2 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-[#3B4D2B] focus:outline-none"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <a
                    href={buildFeedbackRequestEmailHref()}
                    className="w-full min-h-[44px] rounded-xl bg-[#3B4D2B] hover:bg-[#2C3B20] px-4 py-2.5 text-xs font-bold uppercase tracking-wide text-white inline-flex items-center justify-center gap-2 transition-colors text-center"
                  >
                    <Mail className="w-3.5 h-3.5 shrink-0" />
                    Send request
                  </a>
                  <button
                    type="button"
                    onClick={handleCopyFeedbackRequest}
                    className="w-full min-h-[44px] rounded-xl border-[1.5px] border-[#3B4D2B] bg-white hover:bg-[#F3F5F0] px-4 py-2.5 text-xs font-bold uppercase tracking-wide text-[#3B4D2B] inline-flex items-center justify-center gap-2 transition-colors"
                  >
                    {copiedFeedback ? (
                      <>
                        <Check className="w-3.5 h-3.5 shrink-0" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5 shrink-0" />
                        Copy details
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </>
    );
  }

  // =========================================================
  // SCREEN 2: ORDER DETAILS & SELF-SERVICE CHECKS
  // =========================================================
  if (!selectedIntent || !activeOption) {
    return (
      <div className="max-w-lg mx-auto">
        <section className="rounded-3xl border border-[#E2E4DD] bg-white shadow-[0_12px_32px_-8px_rgba(24,24,27,0.08)] overflow-hidden">
          <div className="px-5 py-4 border-b border-zinc-200 flex items-center justify-between gap-3 bg-white">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="w-8 h-8 rounded-lg bg-[#3B4D2B] text-white font-display font-bold text-sm grid place-items-center shrink-0">
                JA
              </span>
              <span className="font-display text-base sm:text-lg font-bold tracking-tight text-zinc-900 leading-tight">
                Jeep Apparel SA Online
              </span>
            </div>
            <button
              type="button"
              onClick={onSignOut}
              className="min-h-[36px] rounded-xl bg-[#3B4D2B] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#2C3B20] transition-colors whitespace-nowrap shrink-0"
            >
              Exit order
            </button>
          </div>

          <div className="p-5 sm:p-6 space-y-5">
            {renderFreshdeskTicketStatusBanner()}

            <div className="space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div className="text-xs font-bold uppercase tracking-wider text-[#3B4D2B] pt-0.5">
                  Order details
                </div>
                <div className="text-right">
                  <div className="text-sm font-bold text-zinc-900 font-mono tabular-nums">
                    Order {order.orderNumber}
                  </div>
                  <div className="text-xs text-zinc-600 mt-0.5">
                    Order Date:{' '}
                    <span className="font-mono font-medium text-zinc-800 tabular-nums">
                      {formatOrderDateSast(
                        order.parcelNinja.orderCreatedAtIso ||
                          order.shopifyOrder?.data?.createdAt ||
                          orderSummaryData?.createdAt ||
                          null
                      )}
                    </span>
                  </div>
                </div>
              </div>

              {(resolvedCustomerName || resolvedContactNumber) && (
                <div
                  className={`rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-3 grid grid-cols-1 ${
                    resolvedCustomerName && resolvedContactNumber ? 'sm:grid-cols-2' : ''
                  } gap-2.5 text-xs`}
                >
                  {resolvedCustomerName && (
                    <div className="flex items-center gap-2 min-w-0">
                      <User className="w-3.5 h-3.5 text-[#3B4D2B] shrink-0" />
                      <div className="min-w-0">
                        <div className="text-[11px] text-zinc-500">Customer name</div>
                        <div className="font-semibold text-zinc-900 truncate">
                          {resolvedCustomerName}
                        </div>
                      </div>
                    </div>
                  )}
                  {resolvedContactNumber && (
                    <div className="flex items-center gap-2 min-w-0">
                      <Phone className="w-3.5 h-3.5 text-[#3B4D2B] shrink-0" />
                      <div className="min-w-0">
                        <div className="text-[11px] text-zinc-500">Contact number</div>
                        <div className="font-semibold font-mono text-zinc-900 truncate">
                          {resolvedContactNumber}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {renderShopifyOrderCard()}
              {renderShipmentCards()}
              {renderMissingAndDelayCards()}
            </div>

            {/* Return Status Overview on Order Details */}
            {returnsList.length > 0 && (
              <div className="rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-3 text-xs text-zinc-800 flex items-center gap-2">
                <RotateCcw className="w-4 h-4 text-[#3B4D2B] shrink-0" />
                <span className="font-semibold">We've found a return request.</span>
              </div>
            )}

            <div>
              <h1 className="font-display text-2xl font-bold tracking-tight text-zinc-900">
                What would you like to check?
              </h1>
              <div className="mt-3 space-y-2.5">
                {QUERY_OPTIONS.map((option) => {
                  const isReturnGreyedOut =
                    option.id === 'check_return' && returnsList.length === 0;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      disabled={isReturnGreyedOut}
                      onClick={() => {
                        if (isReturnGreyedOut) return;
                        window.scrollTo({ top: 0, behavior: 'auto' });
                        if (option.id === 'cannot_submit_return') {
                          setCannotSubmitModalOpen(true);
                          return;
                        }
                        setSelectedIntent(option.id);
                        setCopiedSummary(false);
                        setMissingCheckResult(null);
                        setMissingCheckError(null);
                        setSelectedMissingSku(null);
                        setSelectedMissingTitle('');
                      }}
                      className={
                        isReturnGreyedOut
                          ? 'w-full min-h-[54px] rounded-xl border-[1.5px] border-zinc-200 bg-zinc-100 px-4 py-3.5 text-left text-[15px] font-semibold text-zinc-400 cursor-not-allowed flex items-center justify-between gap-3'
                          : 'w-full min-h-[54px] rounded-xl border-[1.5px] border-zinc-200 bg-white px-4 py-3.5 text-left text-[15px] font-semibold text-zinc-900 hover:border-[#3B4D2B] hover:bg-[#F3F5F0] active:scale-[0.99] transition-all flex items-center justify-between gap-3'
                      }
                    >
                      <span>
                        {option.label}
                        {isReturnGreyedOut && (
                          <span className="ml-2 text-xs font-normal text-zinc-400">
                            (No RMA found)
                          </span>
                        )}
                      </span>
                      <ChevronRight
                        className={`w-4 h-4 shrink-0 ${
                          isReturnGreyedOut ? 'text-zinc-300' : 'text-zinc-400'
                        }`}
                      />
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="px-5 py-3.5 border-t border-zinc-200 bg-zinc-50 text-center text-xs text-zinc-600">
            Need something else?{' '}
            <a
              href={buildReplyDirectlyMailtoHref({
                supportEmail: order.supportReply.supportEmail,
                fallbackMailtoHref: order.supportReply.mailtoHref,
                ticketNumber: order.supportReply.ticketNumber,
                orderNumber: order.orderNumber,
              })}
              className="font-semibold text-[#3B4D2B] underline underline-offset-4 hover:text-[#2C3B20]"
            >
              Reply directly to your support email
            </a>
            {order.supportReply.ticketNumber
              ? ` (Ticket ${order.supportReply.ticketNumber})`
              : ''}{' '}
            for help.
          </div>
        </section>

        {renderModals()}
      </div>
    );
  }

  // =========================================================
  // SCREEN 3: SHOW THE ANSWER AND THE NEXT STEP
  // =========================================================
  const answer = buildAnswer(selectedIntent);

  return (
    <div className="max-w-lg mx-auto">
      <section className="rounded-3xl border border-[#E2E4DD] bg-white shadow-[0_12px_32px_-8px_rgba(24,24,27,0.08)] overflow-hidden">
        <div
          className={`px-5 py-4 border-b border-zinc-200 bg-white ${
            selectedIntent === 'track_delivery'
              ? 'grid grid-cols-[1fr_auto_1fr] items-center gap-2'
              : 'flex items-center justify-between gap-3'
          }`}
        >
          <button
            type="button"
            onClick={() => {
              window.scrollTo({ top: 0, behavior: 'auto' });
              setSelectedIntent(null);
            }}
            className="justify-self-start inline-flex items-center gap-1.5 min-h-[40px] -ml-1 px-1.5 text-sm font-semibold text-[#3B4D2B] hover:text-[#2C3B20] transition-colors whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="w-4 h-4" />
            Back
          </button>
          {selectedIntent === 'track_delivery' ? (
            <>
              <h1 className="justify-self-center font-display text-lg sm:text-xl font-bold tracking-tight text-zinc-900 text-center">
                {activeOption.label}
              </h1>
              <div aria-hidden="true" />
            </>
          ) : (
            <span className="text-xs font-bold text-zinc-600 truncate">
              {activeOption.screenTitle} · <span className="font-mono">{order.orderNumber}</span>
            </span>
          )}
        </div>

        <div className="p-5 sm:p-6 space-y-5">
          {renderFreshdeskTicketStatusBanner()}
          {selectedIntent !== 'track_delivery' && (
            <h1 className="font-display text-2xl font-bold tracking-tight text-zinc-900">
              {activeOption.label}
            </h1>
          )}
          <div className={`rounded-xl border-2 p-5 space-y-3 ${TONE_CLASSES[answer.tone]}`}>
            <h2 className="font-display text-2xl sm:text-3xl font-extrabold uppercase tracking-wide leading-tight">
              {answer.headline}
            </h2>

            <dl className="space-y-1.5 text-sm">
              {selectedIntent === 'check_return' && answer.primaryRma ? (
                <>
                  <div className="flex flex-col sm:flex-row sm:gap-2">
                    <dt className="font-semibold opacity-75 sm:min-w-[150px] shrink-0">
                      Return Reference ID:
                    </dt>
                    <dd className="font-mono font-bold">{answer.primaryRma.rmaNumber}</dd>
                  </div>
                  <div className="flex flex-col sm:flex-row sm:gap-2">
                    <dt className="font-semibold opacity-75 sm:min-w-[150px] shrink-0">
                      Return Resolution:
                    </dt>
                    <dd className="font-medium">{answer.primaryRma.resolutionType}</dd>
                  </div>
                  <div className="flex flex-col sm:flex-row sm:gap-2">
                    <dt className="font-semibold opacity-75 sm:min-w-[150px] shrink-0">
                      Last updated:
                    </dt>
                    <dd className="font-mono text-xs sm:text-sm tabular-nums">
                      {formatDateTimeSast(answer.lastUpdated)}
                    </dd>
                  </div>
                  {answer.primaryRma.items.length > 0 && (
                    <div className="pt-2 border-t border-zinc-200/60 space-y-1 mt-2">
                      <div className="text-xs font-semibold opacity-75 uppercase tracking-wide">
                        Items for return:
                      </div>
                      {answer.primaryRma.items.map((it, idx) => (
                        <div key={idx} className="text-xs text-zinc-800 flex items-start justify-between gap-2">
                          <span>
                            {it.title} ({it.returnReason || 'Not specified'}) ·{' '}
                            <span className="font-mono">{it.sku}</span>
                          </span>
                          <span className="font-mono shrink-0">×{it.quantity}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div className="flex flex-col sm:flex-row sm:gap-2">
                    <dt className="font-semibold opacity-75 sm:min-w-[116px] shrink-0">
                      Latest update:
                    </dt>
                    <dd className="font-medium">{answer.latestUpdate}</dd>
                  </div>
                  <div className="flex flex-col sm:flex-row sm:gap-2">
                    <dt className="font-semibold opacity-75 sm:min-w-[116px] shrink-0">
                      Last updated:
                    </dt>
                    <dd className="font-mono text-xs sm:text-sm tabular-nums">
                      {formatDateTimeSast(answer.lastUpdated)}
                    </dd>
                  </div>
                </>
              )}
            </dl>
          </div>

          {answer.steps && (
            <div
              className={`grid gap-2 ${
                answer.steps.length === 4 ? 'grid-cols-4' : 'grid-cols-3'
              }`}
            >
              {answer.steps.map((label, idx) => {
                const done = idx < answer.currentStep;
                const current = idx === answer.currentStep;
                const isIssue = current && answer.issueStep;
                return (
                  <div key={label} className="flex flex-col items-center text-center gap-1.5">
                    <div
                      className={`w-full h-1.5 rounded-full ${
                        isIssue
                          ? 'bg-red-600'
                          : done || current
                            ? 'bg-[#3B4D2B]'
                            : 'bg-zinc-200'
                      }`}
                    />
                    <span
                      className={`text-[11px] font-semibold leading-tight ${
                        done || current ? 'text-zinc-900' : 'text-zinc-400'
                      }`}
                    >
                      {label}
                    </span>
                    {current && (
                      <span
                        className={`text-[10px] font-bold uppercase tracking-wider ${
                          isIssue ? 'text-red-700' : 'text-[#3B4D2B]'
                        }`}
                      >
                        You are here
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {(selectedIntent === 'order_status' || selectedIntent === 'missing_item') &&
            renderMissingAndDelayCards()}

          {(selectedIntent === 'order_status' ||
            selectedIntent === 'track_delivery' ||
            selectedIntent === 'missing_item') &&
            trackableShipments.length > 0 && (
              <div className="space-y-2">
                {trackableShipments.map((shipment, idx) => (
                  <button
                    key={shipment.shipmentReference}
                    type="button"
                    onClick={() => setTrackingModalShipment(shipment)}
                    className="w-full min-h-[48px] rounded-xl border-[1.5px] border-[#3B4D2B] bg-white px-4 py-3 text-sm font-bold tracking-wide text-[#3B4D2B] hover:bg-[#F3F5F0] transition-colors flex items-center justify-center gap-2"
                  >
                    <Truck className="w-4 h-4" />
                    {trackableShipments.length > 1
                      ? `TRACK PARCEL ${idx + 1} (${shipment.shipmentReference})`
                      : 'TRACK DELIVERY'}
                  </button>
                ))}
              </div>
            )}

          {selectedIntent === 'track_delivery' &&
            shouldShowShipmentReviewNote &&
            renderShipmentReviewNote()}
          {selectedIntent === 'track_delivery' &&
            order.parcelNinja.meta.status === 'unavailable' &&
            renderShipmentUnavailableNote()}

          <div className="rounded-xl border border-zinc-200 bg-white p-4">
            <h2 className="text-sm font-bold text-zinc-900">What happens next?</h2>
            <p className="mt-1 text-sm text-zinc-600 leading-relaxed">
              {selectedIntent === 'check_return' &&
              answer.primaryRma &&
              /approved|collection|transit|received/i.test(answer.primaryRma.returnStatus) ? (
                <>
                  The courier will be in contact to collect the item(s) for return.
                  {answer.primaryRma.trackingNumber?.trim() && answer.trackingUrl && (
                    <>
                      {' '}
                      Your return tracking reference is:{' '}
                      <a
                        href={answer.trackingUrl}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="font-mono font-bold text-[#3B4D2B] underline underline-offset-2"
                      >
                        {answer.primaryRma.trackingNumber.trim()}
                      </a>
                      .
                    </>
                  )}
                </>
              ) : (
                answer.nextText
              )}
            </p>
          </div>

          {selectedIntent === 'missing_item' && (
            <div className="space-y-4">
              <div className="rounded-xl border border-zinc-200 bg-white p-4 space-y-3">
                <div className="text-xs font-bold uppercase tracking-wide text-[#3B4D2B]">
                  Select the item that is missing
                </div>

                {selectableOrderItems.length === 0 ? (
                  <p className="text-xs text-zinc-600">
                    Order items could not be listed right now. Reply to your support email so our
                    team can assist.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {selectableOrderItems.map((item) => {
                      const isSelected = selectedMissingSku === item.sku;
                      return (
                        <button
                          key={item.key}
                          type="button"
                          onClick={() => {
                            setSelectedMissingSku(item.sku);
                            setSelectedMissingTitle(item.title);
                            setMissingCheckError(null);
                            if (missingCheckResult && missingCheckResult.selectedSku !== item.sku) {
                              setMissingCheckResult(null);
                            }
                          }}
                          className={`w-full min-h-[54px] rounded-xl border-[1.5px] px-3.5 py-2.5 text-left transition-all flex items-center justify-between gap-3 ${
                            isSelected
                              ? 'border-[#3B4D2B] bg-[#F3F5F0]'
                              : 'border-zinc-200 bg-white hover:border-zinc-300'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-sm font-semibold text-zinc-900">{item.title}</div>
                            <div className="text-xs text-zinc-500 mt-0.5">
                              {item.variantTitle ? `${item.variantTitle} · ` : ''}Qty{' '}
                              {item.quantity} ·{' '}
                              <span className="font-mono">
                                {formatDisplaySku(item.sku, item.shortSku)}
                              </span>
                            </div>
                          </div>
                          <span
                            className={`w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 ${
                              isSelected
                                ? 'border-[#3B4D2B] bg-[#3B4D2B] text-white'
                                : 'border-zinc-300 bg-white'
                            }`}
                          >
                            {isSelected && <Check className="w-3 h-3" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                <button
                  type="button"
                  disabled={!selectedMissingSku || checkingMissingItem}
                  onClick={handleCheckMissingItem}
                  className="w-full min-h-[48px] rounded-xl bg-[#3B4D2B] hover:bg-[#2C3B20] px-4 py-3 text-sm font-bold tracking-wide text-white disabled:opacity-50 transition-colors"
                >
                  {checkingMissingItem ? 'CHECKING NOTICE RECORDS...' : 'CHECK MISSING ITEM'}
                </button>

                {missingCheckError && (
                  <div
                    role="alert"
                    className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800"
                  >
                    {missingCheckError}
                  </div>
                )}
              </div>

              {missingCheckResult && (
                <div
                  className={`rounded-xl border-2 p-4 space-y-2.5 text-xs ${
                    missingCheckResult.confirmedMissing
                      ? 'border-amber-400 bg-amber-50'
                      : 'border-zinc-300 bg-zinc-50'
                  }`}
                >
                  <div className="font-bold uppercase tracking-wide text-zinc-900">
                    {missingCheckResult.confirmedMissing
                      ? 'Confirmed Missing Item Notice'
                      : missingCheckResult.sourceUnavailable
                        ? 'Notice Check Unavailable'
                        : missingCheckResult.needsReview
                          ? 'Needs Support Review'
                          : 'No Shortage Notice Matched'}
                  </div>
                  <div className="text-zinc-800">
                    <span className="font-semibold">Item:</span> {missingCheckResult.selectedItemTitle}{' '}
                    (<span className="font-mono">{formatDisplaySku(missingCheckResult.selectedSku)}</span>)
                    {missingCheckResult.matchedQuantity
                      ? ` · Missing qty: ${missingCheckResult.matchedQuantity}`
                      : ''}
                  </div>
                  <div className="text-zinc-800">
                    <span className="font-semibold">Shipment:</span>{' '}
                    <span className="font-mono">
                      {missingCheckResult.shipmentReferences.join(', ') || 'Unavailable'}
                    </span>
                  </div>
                  {missingCheckResult.matchedNoticeSummary && (
                    <div className="text-zinc-900 font-medium">
                      {missingCheckResult.matchedNoticeSummary}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {selectedIntent === 'damaged_item' && (
            <div className="rounded-xl border border-zinc-200 bg-white p-4 space-y-3">
              <div className="text-xs font-bold uppercase tracking-wide text-[#3B4D2B]">
                Select the damaged or incorrect item
              </div>
              {selectableOrderItems.length === 0 ? (
                <p className="text-xs text-zinc-600">
                  No order items could be listed right now. You can still submit a return request at{' '}
                  <a
                    href={RETURNS_PORTAL_URL}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="font-semibold text-[#3B4D2B] underline"
                  >
                    {RETURNS_PORTAL_URL}
                  </a>
                  .
                </p>
              ) : (
                <div className="space-y-2">
                  {selectableOrderItems.map((item) => {
                    const isSelected = damagedModalItem?.sku === item.sku;
                    return (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() =>
                          setDamagedModalItem({
                            title: item.title,
                            sku: item.sku,
                            variantTitle: item.variantTitle,
                          })
                        }
                        className={`w-full min-h-[54px] rounded-xl border-[1.5px] px-3.5 py-2.5 text-left transition-all flex items-center justify-between gap-3 ${
                          isSelected
                            ? 'border-[#3B4D2B] bg-[#F3F5F0]'
                            : 'border-zinc-200 bg-white hover:border-[#3B4D2B] hover:bg-[#F3F5F0]'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-zinc-900">{item.title}</div>
                          <div className="text-xs text-zinc-500 mt-0.5">
                            {item.variantTitle ? `${item.variantTitle} · ` : ''}Qty {item.quantity}{' '}
                            · <span className="font-mono">{formatDisplaySku(item.sku, item.shortSku)}</span>
                          </div>
                        </div>
                        <ChevronRight className="w-4 h-4 text-zinc-400 shrink-0" />
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {(selectedIntent === 'order_status' || selectedIntent === 'missing_item') &&
            orderSummaryData && (
              <div className="rounded-xl border border-zinc-200 bg-white overflow-hidden">
                <div className="px-4 py-3 border-b border-zinc-200 bg-zinc-50 flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-xs font-bold text-zinc-900">
                    <Package className="w-3.5 h-3.5 text-[#3B4D2B]" />
                    Items ordered
                  </span>
                  <span className="text-xs font-mono text-zinc-500 tabular-nums">
                    {formatDateTimeSast(orderSummaryData.createdAt)}
                  </span>
                </div>

                <div className="divide-y divide-zinc-100 px-4">
                  {orderSummaryData.lineItems.map((item) => (
                    <div key={item.id} className="py-3 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-zinc-900">{item.title}</div>
                        <div className="text-xs text-zinc-500">
                          {item.variantTitle} · Qty {item.quantity} ·{' '}
                          <span className="font-mono">{formatDisplaySku(item.sku, item.shortSku)}</span>
                        </div>
                      </div>
                      <span className="font-mono text-sm font-semibold text-zinc-900 tabular-nums shrink-0">
                        {formatMoney(orderSummaryData.currency, item.lineTotal)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

          {(selectedIntent === 'order_status' || selectedIntent === 'missing_item') &&
            renderShipmentCards()}

          {answer.needsCloserLook && (
            <div className="rounded-xl border-2 border-amber-400 bg-amber-50 p-4 space-y-3">
              <div className="text-sm font-bold uppercase tracking-wide text-amber-900">
                Contact support
              </div>
              <p className="text-sm text-zinc-800">
                {answer.closerLookReason ||
                  'Share any helpful context below and reply to your support email so our team can assist.'}
              </p>
              <div className="space-y-1.5">
                <label
                  htmlFor="customer-notes-input"
                  className="block text-xs font-semibold text-zinc-800"
                >
                  Anything else we should know? (optional)
                </label>
                <textarea
                  id="customer-notes-input"
                  value={customerNotes}
                  onChange={(e) => setCustomerNotes(e.target.value)}
                  rows={3}
                  placeholder="Add delivery instructions or item details..."
                  className="w-full rounded-xl border-[1.5px] border-zinc-300 bg-white px-3.5 py-2.5 text-base sm:text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-[#3B4D2B] focus:outline-none"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <a
                  href={buildSupportEmailHref(answer.closerLookReason)}
                  className="w-full min-h-[48px] rounded-xl bg-[#3B4D2B] hover:bg-[#2C3B20] px-4 py-3 text-sm font-bold tracking-wide text-white transition-colors inline-flex items-center justify-center gap-2 text-center"
                >
                  <Mail className="w-4 h-4 shrink-0" />
                  REPLY TO SUPPORT EMAIL
                </a>
                <button
                  type="button"
                  onClick={() => handleCopyEscalation(answer.closerLookReason)}
                  className="w-full min-h-[48px] rounded-xl border-[1.5px] border-[#3B4D2B] bg-white hover:bg-[#F3F5F0] px-4 py-3 text-sm font-bold tracking-wide text-[#3B4D2B] transition-colors inline-flex items-center justify-center gap-2"
                >
                  {copiedSummary ? (
                    <>
                      <Check className="w-4 h-4 shrink-0" />
                      DETAILS COPIED
                    </>
                  ) : (
                    <>
                      <Copy className="w-4 h-4 shrink-0" />
                      COPY SUMMARY
                    </>
                  )}
                </button>
              </div>
              {order.supportReply.ticketNumber && (
                <p className="text-xs text-zinc-700">
                  Linked support ticket:{' '}
                  <span className="font-mono font-semibold text-zinc-900">
                    {order.supportReply.ticketNumber}
                  </span>
                </p>
              )}
            </div>
          )}
        </div>

        <div className="px-5 py-3.5 border-t border-zinc-200 bg-zinc-50 text-center text-xs text-zinc-600 flex flex-wrap items-center justify-center gap-1.5">
          <Mail className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
          <span>
            Need something else?{' '}
            <a
              href={buildFollowUpTicketMailtoHref({
                supportEmail: order.supportReply.supportEmail,
                fallbackMailtoHref: order.supportReply.mailtoHref,
                ticketNumber: order.supportReply.ticketNumber,
                orderNumber: order.orderNumber,
                topicLabel: activeOption?.label,
                reason: answer.closerLookReason,
                missingItemsSummary:
                  missingItemNotices.length > 0
                    ? missingItemNotices
                        .map(
                          (m) =>
                            `${m.quantity !== null ? `${m.quantity} x ` : ''}${m.sku} (${m.shipmentReference})`
                        )
                        .join('; ')
                    : null,
                customerNotes,
              })}
              className="font-semibold text-[#3B4D2B] underline underline-offset-4 hover:text-[#2C3B20]"
            >
              Follow up on your support ticket
            </a>
            {order.supportReply.ticketNumber
              ? ` (${order.supportReply.ticketNumber})`
              : ''}{' '}
            for help.
          </span>
        </div>
      </section>

      {trackingModalShipment && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="tracking-modal-title"
        >
          <div className="w-full max-w-md rounded-2xl bg-white border border-zinc-200 shadow-2xl overflow-hidden max-h-[85vh] flex flex-col">
            <div className="px-5 py-4 border-b border-zinc-200 flex items-center justify-between gap-3">
              <h2 id="tracking-modal-title" className="text-base font-bold text-zinc-900">
                {trackingModalShipment.courierName} — Tracking
              </h2>
              <button
                type="button"
                onClick={() => setTrackingModalShipment(null)}
                className="min-h-[40px] min-w-[40px] rounded-lg flex items-center justify-center text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
                aria-label="Close tracking details"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4">
              <div className="rounded-xl border border-zinc-200 bg-[#F3F5F0] p-3.5 space-y-1 text-xs">
                <div>
                  <span className="font-semibold text-zinc-600">Parcel: </span>
                  <span className="font-mono font-bold text-zinc-900">
                    {trackingModalShipment.shipmentReference}
                  </span>
                </div>
                <div>
                  <span className="font-semibold text-zinc-600">Waybill / Tracking: </span>
                  {safeHttpsTrackingUrl(trackingModalShipment.trackingUrl) ? (
                    <a
                      href={safeHttpsTrackingUrl(trackingModalShipment.trackingUrl)!}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="font-mono font-semibold text-[#3B4D2B] underline"
                    >
                      {trackingModalShipment.trackingNumber || 'Open carrier tracking'}
                    </a>
                  ) : (
                    <span className="font-mono text-zinc-900">
                      {trackingModalShipment.trackingNumber || 'Tracking isn’t available yet.'}
                    </span>
                  )}
                </div>
                <div>
                  <span className="font-semibold text-zinc-600">Stage: </span>
                  <span className="font-semibold text-zinc-900">
                    {trackingModalShipment.warehouseStage}
                  </span>
                </div>
              </div>

              {trackingModalShipment.events.length === 0 ? (
                <p className="text-sm text-zinc-600">No courier scan events recorded yet.</p>
              ) : (
                <ol className="space-y-3 text-xs">
                  {trackingModalShipment.events.map((ev, idx) => (
                    <li
                      key={ev.id}
                      className="flex items-start justify-between gap-3 border-b border-zinc-100 pb-2.5 last:border-b-0 last:pb-0"
                    >
                      <div className="flex items-start gap-2 min-w-0">
                        <Clock
                          className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${
                            idx === 0 ? 'text-[#3B4D2B]' : 'text-zinc-400'
                          }`}
                        />
                        <div className="min-w-0">
                          <div className="font-semibold text-zinc-900">{ev.statusLabel}</div>
                          {ev.location && <div className="text-zinc-500">{ev.location}</div>}
                        </div>
                      </div>
                      <span className="font-mono text-zinc-500 tabular-nums whitespace-nowrap shrink-0">
                        {formatDateTimeSast(ev.timestamp)}
                      </span>
                    </li>
                  ))}
                </ol>
              )}

              <button
                type="button"
                onClick={() => setTrackingModalShipment(null)}
                className="w-full min-h-[44px] rounded-xl border-[1.5px] border-[#3B4D2B] text-sm font-bold text-[#3B4D2B] hover:bg-[#F3F5F0] transition-colors"
              >
                Close Tracking
              </button>
            </div>
          </div>
        </div>
      )}

      {renderModals()}
    </div>
  );
}
