import type {
  CustomerFulfilmentDelayNoticeDTO,
  CustomerMissingItemNoticeDTO,
  CustomerShipmentDTO,
  CustomerWarehouseNoticesSectionDTO,
  FulfillmentStatus,
} from '../../src/types/portal.ts';
import type { StoreIntegrationConfig } from '../config/storeConfig.ts';
import { deriveShortSku } from './parcelNinjaProvider.ts';

export interface SheetEmailRow {
  id: string;
  from: string;
  to: string;
  date: string;
  subject: string;
  body: string;
}

export interface SheetSyncResult {
  ok: true;
  tabTitle: string;
  headersVerified: boolean;
  rowCount: number;
  syncedAtIso: string;
}

export interface SheetSyncError {
  ok: false;
  status: number;
  error: string;
}

export interface WarehouseNoticeProvider {
  getNoticesForVerifiedOrder(params: {
    orderNumber: string;
    shipments: CustomerShipmentDTO[];
    paidDateIso?: string | null;
    orderFulfillmentStatus?: FulfillmentStatus | null;
    now?: Date;
  }): Promise<CustomerWarehouseNoticesSectionDTO>;
  isAccessLikelyConfigured(): Promise<boolean>;
  syncWithOAuthToken?(oauthAccessToken: string): Promise<SheetSyncResult | SheetSyncError>;
  clearSyncedCache?(): void;
}

const SA_TIMEZONE = 'Africa/Johannesburg';
const UNAVAILABLE_NOTICE_MESSAGE = "We couldn't check warehouse notices right now.";

export function formatSaCalendarDay(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: SA_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value || '0000';
  const m = parts.find((p) => p.type === 'month')?.value || '00';
  const d = parts.find((p) => p.type === 'day')?.value || '00';
  return `${y}-${m}-${d}`;
}

function formatPaidDateLabel(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: SA_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).formatToParts(date);
  const d = parts.find((p) => p.type === 'day')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const y = parts.find((p) => p.type === 'year')?.value;
  return d && m && y ? `${d} ${m} ${y}` : formatSaCalendarDay(date);
}

function countSaWorkingDaysBetween(startDate: Date, endDate: Date): number {
  const startDay = formatSaCalendarDay(startDate);
  const endDay = formatSaCalendarDay(endDate);
  if (endDay <= startDay) return 0;

  let cursor = new Date(`${startDay}T12:00:00Z`);
  const target = new Date(`${endDay}T12:00:00Z`);
  let workingDays = 0;

  while (cursor.getTime() < target.getTime()) {
    cursor = new Date(cursor.getTime() + 86_400_000);
    const dow = cursor.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      workingDays += 1;
    }
  }
  return workingDays;
}

/**
 * Parses timestamps in Google Sheets 'UNFULFILLED'!E (`Alert Received At`) formatted values.
 * Supports ISO-8601, `YYYY-MM-DD HH:mm(:ss)`, `DD/MM/YYYY HH:mm(:ss)`, and `DD/MM/YYYY` / `YYYY-MM-DD`.
 * Bare dates/times without timezone offset are interpreted in Africa/Johannesburg (+02:00).
 */
export function parseSheetAlertTimestamp(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  // ISO with explicit Z or +/-HH:MM timezone
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    const ms = Date.parse(trimmed);
    return Number.isNaN(ms) ? null : ms;
  }

  // YYYY-MM-DD[ T]HH:mm(:ss)?
  const isoLocalMatch = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/
  );
  if (isoLocalMatch) {
    const [, yyyy, mm, dd, hh, min, ss = '00'] = isoLocalMatch;
    const ms = Date.parse(`${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}+02:00`);
    return Number.isNaN(ms) ? null : ms;
  }

  // DD/MM/YYYY with optional HH:mm(:ss)?
  const dmyMatch = trimmed.match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/
  );
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = Number(dmyMatch[2]);
    const year = Number(dmyMatch[3]);
    const hh = dmyMatch[4] ? Number(dmyMatch[4]) : 0;
    const min = dmyMatch[5] ? Number(dmyMatch[5]) : 0;
    const ss = dmyMatch[6] ? Number(dmyMatch[6]) : 0;
    if (month < 1 || month > 12 || day < 1 || day > 31 || hh > 23 || min > 59 || ss > 59) {
      return null;
    }
    const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(
      day
    ).padStart(2, '0')}T${String(hh).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(
      ss
    ).padStart(2, '0')}+02:00`;
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return null;
    const check = new Date(ms + 2 * 3600_000);
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() + 1 !== month ||
      check.getUTCDate() !== day
    ) {
      return null;
    }
    return ms;
  }

  // Date-only YYYY-MM-DD
  const dateOnly = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    const ms = Date.parse(`${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T00:00:00+02:00`);
    return Number.isNaN(ms) ? null : ms;
  }

  const fallbackMs = Date.parse(trimmed);
  return Number.isNaN(fallbackMs) ? null : fallbackMs;
}

function normalizeExactOrderNumber(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/^#/, '');
}

function isUnfulfilledHeaderRow(row: unknown[]): boolean {
  const colA = String(row[0] ?? '').trim().toLowerCase();
  const colC = String(row[2] ?? '').trim().toLowerCase();
  const colE = String(row[4] ?? '').trim().toLowerCase();
  return (
    colA === 'order number' ||
    colA === 'ordernumber' ||
    colA === 'order' ||
    colC === 'status' ||
    colE === 'alert received at' ||
    colE === 'alertreceivedat'
  );
}

function isMissingHeaderRow(row: unknown[]): boolean {
  const colB = String(row[1] ?? '').trim().toLowerCase();
  const colC = String(row[2] ?? '').trim().toLowerCase();
  const colG = String(row[6] ?? '').trim().toLowerCase();
  return (
    colB === 'shipment id' ||
    colB === 'shipmentid' ||
    colC === 'sku' ||
    colG === 'resolved'
  );
}

function isFulfilmentContradictingUnfulfilled(
  shipments: CustomerShipmentDTO[],
  orderFulfillmentStatus?: FulfillmentStatus | null
): boolean {
  const shipmentsFulfilled =
    shipments.length > 0 &&
    shipments.every((s) =>
      ['DELIVERED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'FULFILLED', 'AWAITING_COURIER'].includes(
        s.shipmentStatus
      )
    );
  const summaryFulfilled = Boolean(
    orderFulfillmentStatus &&
      [
        'FULFILLED',
        'DELIVERED',
        'IN_TRANSIT',
        'OUT_FOR_DELIVERY',
        'AWAITING_COLLECTION',
      ].includes(orderFulfillmentStatus)
  );
  return shipmentsFulfilled || summaryFulfilled;
}

export function evaluateMissingItemsFromTabValues(params: {
  values: unknown[][];
  shipments: CustomerShipmentDTO[];
}): CustomerMissingItemNoticeDTO[] {
  if (!Array.isArray(params.values) || params.values.length === 0) return [];

  const shipmentRefs = new Set(
    params.shipments.map((s) => s.shipmentReference.trim().toUpperCase()).filter(Boolean)
  );
  if (shipmentRefs.size === 0) return [];

  const deduped = new Map<string, CustomerMissingItemNoticeDTO>();

  for (let i = 0; i < params.values.length; i++) {
    const r = params.values[i];
    if (!Array.isArray(r)) continue;
    if (i === 0 && isMissingHeaderRow(r)) continue;

    const shpRef = String(r[1] ?? '').trim().toUpperCase();
    const sku = String(r[2] ?? '').trim().toUpperCase();
    const rawResolved = r[6];
    const resolvedStr = typeof rawResolved === 'string' ? rawResolved.trim() : '';
    const isExplicitlyUnresolved = rawResolved === false || resolvedStr === 'FALSE';

    if (!shpRef || !sku) continue;
    if (!shipmentRefs.has(shpRef)) continue;
    // Only show rows where Resolved (G) is explicitly FALSE. Never treat blanks as unresolved.
    if (!isExplicitlyUnresolved) continue;

    const qtyRaw = String(r[3] ?? '').trim();
    const qtyNum = qtyRaw !== '' ? Number(qtyRaw) : NaN;
    const quantity = Number.isInteger(qtyNum) && qtyNum > 0 ? qtyNum : null;

    const dedupeKey = `${shpRef}::${sku}`;
    const existing = deduped.get(dedupeKey);
    if (existing) {
      if (existing.quantity === null && quantity !== null) {
        existing.quantity = quantity;
        existing.noticeSummary = `Missing item noted on parcel ${shpRef}: ${quantity} × ${sku}`;
      }
      continue;
    }

    let itemTitle = sku;
    for (const s of params.shipments) {
      const foundItem = s.items.find((it) => it.sku.trim().toUpperCase() === sku);
      if (foundItem) {
        itemTitle = foundItem.title;
        break;
      }
    }

    deduped.set(dedupeKey, {
      shipmentReference: shpRef,
      sku,
      shortSku: deriveShortSku(sku),
      itemTitle,
      quantity,
      noticeSummary:
        quantity !== null
          ? `Missing item noted on parcel ${shpRef}: ${quantity} × ${sku}`
          : `Missing item noted on parcel ${shpRef}: ${sku}`,
      reportedAt: null,
    });
  }

  return Array.from(deduped.values());
}

export function evaluateUnfulfilledFromTabValues(params: {
  values: unknown[][];
  orderNumber: string;
  shipments: CustomerShipmentDTO[];
  paidDateIso?: string | null;
  orderFulfillmentStatus?: FulfillmentStatus | null;
  now: Date;
}): {
  status: 'available' | 'empty' | 'unavailable';
  notice: CustomerFulfilmentDelayNoticeDTO | null;
} {
  const rows = (params.values || []).filter((r, idx) => {
    if (!Array.isArray(r)) return false;
    if (idx === 0 && isUnfulfilledHeaderRow(r)) return false;
    return r.some((cell) => String(cell ?? '').trim() !== '');
  });

  if (rows.length === 0) {
    return { status: 'empty', notice: null };
  }

  const targetOrderNumber = normalizeExactOrderNumber(params.orderNumber);
  if (!targetOrderNumber) {
    return { status: 'empty', notice: null };
  }

  const matchingRows = rows.filter((r) => {
    const ordNum = normalizeExactOrderNumber(r[0]);
    const status = String(r[2] ?? '').trim().toUpperCase();
    return Boolean(ordNum) && ordNum === targetOrderNumber && status === 'UNFULFILLED';
  });

  if (matchingRows.length === 0) {
    // Note: No matching row does NOT prove the order was fulfilled.
    return { status: 'empty', notice: null };
  }

  if (isFulfilmentContradictingUnfulfilled(params.shipments, params.orderFulfillmentStatus)) {
    return { status: 'empty', notice: null };
  }

  let newestMatchMs: number | null = null;
  for (const r of matchingRows) {
    const ts = parseSheetAlertTimestamp(r[4]);
    if (ts !== null && (newestMatchMs === null || ts > newestMatchMs)) {
      newestMatchMs = ts;
    }
  }

  const alertDateObj = newestMatchMs !== null ? new Date(newestMatchMs) : null;
  const alertDate = alertDateObj
    ? formatSaCalendarDay(alertDateObj)
    : formatSaCalendarDay(params.now);
  const alertTimestampIso = alertDateObj ? alertDateObj.toISOString() : null;

  let paidDateIso: string | null = null;
  let paidDateLabel: string | null = null;
  let workingDaysElapsed: number | null = null;
  let moreThanThreeWorkingDays = false;

  if (params.paidDateIso) {
    const paidMs = Date.parse(params.paidDateIso);
    if (!Number.isNaN(paidMs)) {
      const paidDate = new Date(paidMs);
      paidDateIso = paidDate.toISOString();
      paidDateLabel = formatPaidDateLabel(paidDate);
      workingDaysElapsed = countSaWorkingDaysBetween(paidDate, params.now);
      moreThanThreeWorkingDays = workingDaysElapsed > 3;
    }
  }

  return {
    status: 'available',
    notice: {
      alertDate,
      alertTimestampIso,
      statusLabel: 'UNFULFILLED',
      summary: `Order ${targetOrderNumber} is noted to be UNFULFILLED on the warehouse alert feed.`,
      suppressedByFulfilment: false,
      paidDateIso,
      paidDateLabel,
      workingDaysElapsed,
      moreThanThreeWorkingDays,
    },
  };
}

// ---------------------------------------------------------------------------
// Legacy email-feed parsers preserved ONLY for existing test-path compatibility
// until unattended backend read passes and cutover is approved.
// ---------------------------------------------------------------------------

function decodeBasicHtml(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&ndash;|&mdash;/gi, '-')
    .replace(/[–—]/g, '-')
    .replace(/\r\n/g, '\n');
}

function isAllowedSender(fromRaw: string, allowedSenders: string[]): boolean {
  const lower = fromRaw.toLowerCase();
  return allowedSenders.some((s) => lower.includes(s.toLowerCase()));
}

/** @deprecated Legacy email-feed test-path parser — preserved until cutover approval. */
export function parseMissingItemNoticesFromRows(params: {
  rows: SheetEmailRow[];
  shipments: CustomerShipmentDTO[];
  allowedSenders: string[];
}): { missingItems: CustomerMissingItemNoticeDTO[]; needsReview: boolean } {
  const shipmentRefs = new Set(
    params.shipments.map((s) => s.shipmentReference.trim().toUpperCase()).filter(Boolean)
  );
  if (shipmentRefs.size === 0) return { missingItems: [], needsReview: false };

  const deduped = new Map<string, CustomerMissingItemNoticeDTO>();
  let needsReview = false;

  for (const row of params.rows) {
    if (!isAllowedSender(row.from || '', params.allowedSenders)) continue;
    const text = decodeBasicHtml(`${row.subject || ''}\n${row.body || ''}`);
    const lines = text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    let currentShp: string | null = null;
    for (const line of lines) {
      const shpMatch = line.match(/\b(SHP-[A-Z0-9-]+)\b/i);
      if (shpMatch) {
        currentShp = shpMatch[1].toUpperCase();
      }
      const targetShp = shpMatch ? shpMatch[1].toUpperCase() : currentShp;
      if (!targetShp || !shipmentRefs.has(targetShp)) continue;

      const skuMatch =
        line.match(/\bSKU[:\s-]+([A-Z]\d{2,4}-[A-Z0-9-]+)\b/i) ||
        line.match(/\b([A-Z]\d{2,4}-[A-Z0-9-]{4,})\b/i);
      if (!skuMatch) {
        if (/unable to locate|missing/i.test(line) && shpMatch) {
          needsReview = true;
        }
        continue;
      }

      const sku = skuMatch[1].toUpperCase();
      const qtyMatch = line.match(/(?:QTY|shortage\s+qty)[:\s-]*(\d+)/i);
      const quantity = qtyMatch ? Number.parseInt(qtyMatch[1], 10) : 1;

      const key = `${targetShp}::${sku}`;
      if (deduped.has(key)) continue;

      let itemTitle = sku;
      for (const s of params.shipments) {
        const found = s.items.find((i) => i.sku.trim().toUpperCase() === sku);
        if (found) {
          itemTitle = found.title;
          break;
        }
      }

      deduped.set(key, {
        shipmentReference: targetShp,
        sku,
        shortSku: deriveShortSku(sku),
        itemTitle,
        quantity,
        noticeSummary: `Missing item noted on parcel ${targetShp}: ${quantity} × ${sku}`,
        reportedAt: row.date || null,
      });
    }
  }

  return {
    missingItems: Array.from(deduped.values()),
    needsReview,
  };
}

/** @deprecated Legacy email-feed test-path parser — preserved until cutover approval. */
export function parseFulfilmentDelayNoticeFromRows(params: {
  rows: SheetEmailRow[];
  orderNumber: string;
  allowedSenders: string[];
  now: Date;
  missingItems: CustomerMissingItemNoticeDTO[];
  shipments: CustomerShipmentDTO[];
  paidDateIso?: string | null;
}): {
  status: 'available' | 'empty';
  notice: CustomerFulfilmentDelayNoticeDTO | null;
} {
  const targetOrder = normalizeExactOrderNumber(params.orderNumber);
  if (!targetOrder) return { status: 'empty', notice: null };

  const todayDay = formatSaCalendarDay(params.now);

  for (const row of params.rows) {
    if (!isAllowedSender(row.from || '', params.allowedSenders)) continue;
    const text = decodeBasicHtml(`${row.subject || ''}\n${row.body || ''}`);
    const rowDayMs = parseSheetAlertTimestamp(row.date);
    const rowDay = rowDayMs !== null ? formatSaCalendarDay(new Date(rowDayMs)) : null;
    if (rowDay && rowDay !== todayDay) continue;

    const orderRegex = new RegExp(`(?:^|\\s)#?${targetOrder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`, 'im');
    if (!orderRegex.test(text)) continue;

    const blockIdx = text.search(orderRegex);
    const snippet = text.slice(Math.max(0, blockIdx), blockIdx + 240);
    if (!/status:\s*UNFULFILLED/i.test(snippet)) continue;

    if (isFulfilmentContradictingUnfulfilled(params.shipments)) {
      continue;
    }

    let paidDate: Date | null = null;
    if (params.paidDateIso) {
      const ms = Date.parse(params.paidDateIso);
      if (!Number.isNaN(ms)) paidDate = new Date(ms);
    } else {
      const placedMatch = snippet.match(/placed\s+(\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4})/i);
      if (placedMatch) {
        const ms = Date.parse(`${placedMatch[1]} 00:00:00 +02:00`);
        if (!Number.isNaN(ms)) paidDate = new Date(ms);
      }
    }

    const workingDaysElapsed = paidDate ? countSaWorkingDaysBetween(paidDate, params.now) : null;
    const moreThanThreeWorkingDays =
      workingDaysElapsed !== null ? workingDaysElapsed > 3 : false;

    return {
      status: 'available',
      notice: {
        alertDate: todayDay,
        alertTimestampIso: rowDayMs !== null ? new Date(rowDayMs).toISOString() : null,
        statusLabel: 'UNFULFILLED',
        summary: `Order ${targetOrder} is noted to be UNFULFILLED on today's warehouse alert.`,
        suppressedByFulfilment: false,
        paidDateIso: paidDate ? paidDate.toISOString() : null,
        paidDateLabel: paidDate ? formatPaidDateLabel(paidDate) : null,
        workingDaysElapsed,
        moreThanThreeWorkingDays,
      },
    };
  }

  return { status: 'empty', notice: null };
}

/**
 * Read-only Google Sheets warehouse notice provider using structured tabs:
 * - 'Hold/Missing/Investigation'!A:J (Missing items / holds)
 * - 'UNFULFILLED'!A:G (Unfulfilled order alerts)
 *
 * Uses dedicated Cloud Run service account metadata token server-side
 * (jeep-triage-portal@weighty-arch-484310-b1.iam.gserviceaccount.com).
 * Never reads or falls back to 'Raw emails' or 'Processed Messages'.
 */
export class GoogleSheetsNoticeProvider implements WarehouseNoticeProvider {
  private readonly config: StoreIntegrationConfig;
  /** Preserved strictly for the existing /api/warehouse-sheets/sync test path until cutover approval. */
  private legacySyncedRows: SheetEmailRow[] | null = null;

  constructor(config: StoreIntegrationConfig) {
    this.config = config;
  }

  public clearSyncedCache(): void {
    this.legacySyncedRows = null;
  }

  /**
   * Preserved strictly for the existing /api/warehouse-sheets/sync test path until cutover approval.
   * Explicitly blocks reading 'Raw emails' or 'Processed Messages'.
   */
  public async syncWithOAuthToken(oauthAccessToken: string): Promise<SheetSyncResult | SheetSyncError> {
    if (!this.config.warehouseSheetId) {
      return { ok: false, status: 500, error: 'Warehouse sheet ID is not configured.' };
    }
    try {
      const sheetId = encodeURIComponent(this.config.warehouseSheetId);
      const metaRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=sheets.properties`,
        {
          headers: { Authorization: `Bearer ${oauthAccessToken}` },
          signal: AbortSignal.timeout(8_000),
        }
      );
      if (!metaRes.ok) {
        return {
          ok: false,
          status: metaRes.status,
          error: `Sheets metadata lookup returned HTTP ${metaRes.status}.`,
        };
      }
      const metaJson = (await metaRes.json()) as {
        sheets?: Array<{ properties?: { sheetId?: number; title?: string } }>;
      };
      const sheetMatch = (metaJson.sheets || []).find(
        (s) => s.properties?.sheetId === this.config.warehouseSheetGid
      );
      const tabTitle = sheetMatch?.properties?.title?.trim();
      if (!tabTitle) {
        return { ok: false, status: 404, error: 'Configured sheet tab GID not found.' };
      }
      if (/^(raw emails|processed messages)$/i.test(tabTitle)) {
        return {
          ok: false,
          status: 422,
          error: `Tab '${tabTitle}' is disallowed.`,
        };
      }

      const range = encodeURIComponent(`'${tabTitle}'!A1:F`);
      const valuesRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}`,
        {
          headers: { Authorization: `Bearer ${oauthAccessToken}` },
          signal: AbortSignal.timeout(8_000),
        }
      );
      if (!valuesRes.ok) {
        return {
          ok: false,
          status: valuesRes.status,
          error: `Sheets values lookup returned HTTP ${valuesRes.status}.`,
        };
      }

      const valuesJson = (await valuesRes.json()) as { values?: string[][] };
      const rows = valuesJson.values || [];
      const headers = (rows[0] || []).map((h) => String(h || '').trim().toLowerCase());
      const expected = ['id', 'from', 'to', 'date', 'subject', 'body'];
      const headersVerified =
        headers.length >= 6 && expected.every((exp, idx) => headers[idx] === exp);

      if (!headersVerified) {
        return {
          ok: false,
          status: 422,
          error: 'Sheet A1:F1 headers do not match expected schema.',
        };
      }

      this.legacySyncedRows = rows.slice(1).map((r) => ({
        id: String(r[0] || ''),
        from: String(r[1] || ''),
        to: String(r[2] || ''),
        date: String(r[3] || ''),
        subject: String(r[4] || ''),
        body: String(r[5] || ''),
      }));

      return {
        ok: true,
        tabTitle,
        headersVerified: true,
        rowCount: this.legacySyncedRows.length,
        syncedAtIso: new Date().toISOString(),
      };
    } catch {
      return { ok: false, status: 502, error: 'Failed to connect to Google Sheets API.' };
    }
  }

  private async getReadOnlyAccessToken(): Promise<string | null> {
    try {
      const metadataUrl =
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token?scopes=' +
        encodeURIComponent('https://www.googleapis.com/auth/spreadsheets.readonly');
      const res = await fetch(metadataUrl, {
        headers: { 'Metadata-Flavor': 'Google' },
        signal: AbortSignal.timeout(2_500),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { access_token?: string };
      return data.access_token?.trim() || null;
    } catch {
      return null;
    }
  }

  public async isAccessLikelyConfigured(): Promise<boolean> {
    if (this.legacySyncedRows !== null) return true;
    if (!this.config.warehouseSheetId) return false;
    const token = await this.getReadOnlyAccessToken();
    if (!token) return false;
    try {
      const sheetId = encodeURIComponent(this.config.warehouseSheetId);
      const res = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=spreadsheetId`,
        {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(5_000),
        }
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  private async fetchTabValues(accessToken: string, range: string): Promise<unknown[][]> {
    const sheetId = encodeURIComponent(this.config.warehouseSheetId);
    const encodedRange = encodeURIComponent(range);
    const res = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodedRange}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(8_000),
      }
    );
    if (!res.ok) {
      const err = new Error(
        `Sheets values.get for range ${range} returned HTTP ${res.status}.`
      ) as Error & {
        httpStatus?: number;
      };
      err.httpStatus = res.status;
      throw err;
    }
    const data = (await res.json()) as { values?: unknown[][] };
    return Array.isArray(data.values) ? data.values : [];
  }

  public async getNoticesForVerifiedOrder(params: {
    orderNumber: string;
    shipments: CustomerShipmentDTO[];
    paidDateIso?: string | null;
    orderFulfillmentStatus?: FulfillmentStatus | null;
    now?: Date;
  }): Promise<CustomerWarehouseNoticesSectionDTO> {
    const now = params.now || new Date();

    // Legacy test-path cache used only when explicitly populated via POST /api/warehouse-sheets/sync
    if (this.legacySyncedRows !== null) {
      const parsedMissing = parseMissingItemNoticesFromRows({
        rows: this.legacySyncedRows,
        shipments: params.shipments,
        allowedSenders: this.config.warehouseAllowedSenders,
      });
      const parsedDelay = parseFulfilmentDelayNoticeFromRows({
        rows: this.legacySyncedRows,
        orderNumber: params.orderNumber,
        allowedSenders: this.config.warehouseAllowedSenders,
        now,
        missingItems: parsedMissing.missingItems,
        shipments: params.shipments,
        paidDateIso: params.paidDateIso,
      });
      const hasAny = parsedMissing.missingItems.length > 0 || parsedDelay.notice !== null;
      return {
        meta: {
          sourceName: 'Warehouse Notices',
          status: hasAny ? 'available' : 'empty',
          lastUpdatedAt: new Date().toISOString(),
          servedFromCache: false,
          statusMessage: hasAny
            ? 'Verified warehouse notice(s) found.'
            : 'No missing-item or fulfilment delay notice found for this order.',
          demoMode: false,
        },
        missingItems: parsedMissing.missingItems,
        fulfilmentDelay: parsedDelay.notice,
        needsReview: parsedMissing.needsReview,
        missingItemsCheckStatus: parsedMissing.missingItems.length > 0 ? 'available' : 'empty',
        missingItemsCheckMessage: null,
        fulfilmentDelayCheckStatus: parsedDelay.notice ? 'available' : 'empty',
        fulfilmentDelayCheckMessage: null,
      };
    }

    if (!this.config.warehouseSheetId) {
      return {
        meta: {
          sourceName: 'Warehouse Notices',
          status: 'unavailable',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: UNAVAILABLE_NOTICE_MESSAGE,
          demoMode: false,
        },
        missingItems: [],
        fulfilmentDelay: null,
        needsReview: false,
        missingItemsCheckStatus: 'unavailable',
        missingItemsCheckMessage: UNAVAILABLE_NOTICE_MESSAGE,
        fulfilmentDelayCheckStatus: 'unavailable',
        fulfilmentDelayCheckMessage: UNAVAILABLE_NOTICE_MESSAGE,
      };
    }

    const token = await this.getReadOnlyAccessToken();
    if (!token) {
      return {
        meta: {
          sourceName: 'Warehouse Notices',
          status: 'unavailable',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: UNAVAILABLE_NOTICE_MESSAGE,
          demoMode: false,
        },
        missingItems: [],
        fulfilmentDelay: null,
        needsReview: false,
        missingItemsCheckStatus: 'unavailable',
        missingItemsCheckMessage: UNAVAILABLE_NOTICE_MESSAGE,
        fulfilmentDelayCheckStatus: 'unavailable',
        fulfilmentDelayCheckMessage: UNAVAILABLE_NOTICE_MESSAGE,
      };
    }

    let missingItems: CustomerMissingItemNoticeDTO[] = [];
    let missingCheckStatus: 'available' | 'empty' | 'unavailable' = 'empty';
    let missingCheckMessage: string | null = null;

    let fulfilmentDelay: CustomerFulfilmentDelayNoticeDTO | null = null;
    let delayCheckStatus: 'available' | 'empty' | 'unavailable' = 'empty';
    let delayCheckMessage: string | null = null;

    // 1. Read ONLY 'Hold/Missing/Investigation'!A:J
    try {
      const missingValues = await this.fetchTabValues(token, "'Hold/Missing/Investigation'!A:J");
      missingItems = evaluateMissingItemsFromTabValues({
        values: missingValues,
        shipments: params.shipments,
      });
      missingCheckStatus = missingItems.length > 0 ? 'available' : 'empty';
    } catch {
      missingCheckStatus = 'unavailable';
      missingCheckMessage = UNAVAILABLE_NOTICE_MESSAGE;
    }

    // 2. Read ONLY 'UNFULFILLED'!A:G
    try {
      const unfulfilledValues = await this.fetchTabValues(token, "'UNFULFILLED'!A:G");
      const delayResult = evaluateUnfulfilledFromTabValues({
        values: unfulfilledValues,
        orderNumber: params.orderNumber,
        shipments: params.shipments,
        paidDateIso: params.paidDateIso,
        orderFulfillmentStatus: params.orderFulfillmentStatus,
        now,
      });
      delayCheckStatus = delayResult.status;
      fulfilmentDelay = delayResult.notice;
      if (delayCheckStatus === 'unavailable') {
        delayCheckMessage = UNAVAILABLE_NOTICE_MESSAGE;
      }
    } catch {
      delayCheckStatus = 'unavailable';
      delayCheckMessage = UNAVAILABLE_NOTICE_MESSAGE;
    }

    const anyFailed =
      missingCheckStatus === 'unavailable' || delayCheckStatus === 'unavailable';

    if (anyFailed) {
      return {
        meta: {
          sourceName: 'Warehouse Notices',
          status: 'unavailable',
          lastUpdatedAt:
            missingCheckStatus !== 'unavailable' || delayCheckStatus !== 'unavailable'
              ? new Date().toISOString()
              : null,
          servedFromCache: false,
          statusMessage: UNAVAILABLE_NOTICE_MESSAGE,
          demoMode: false,
        },
        missingItems,
        fulfilmentDelay,
        needsReview: false,
        missingItemsCheckStatus: missingCheckStatus,
        missingItemsCheckMessage: missingCheckMessage,
        fulfilmentDelayCheckStatus: delayCheckStatus,
        fulfilmentDelayCheckMessage: delayCheckMessage,
      };
    }

    const hasAnyNotice = missingItems.length > 0 || fulfilmentDelay !== null;
    return {
      meta: {
        sourceName: 'Warehouse Notices',
        status: hasAnyNotice ? 'available' : 'empty',
        lastUpdatedAt: new Date().toISOString(),
        servedFromCache: false,
        statusMessage: hasAnyNotice
          ? 'Verified warehouse notice(s) found.'
          : 'No missing-item or fulfilment delay notice found for this order.',
        demoMode: false,
      },
      missingItems,
      fulfilmentDelay,
      needsReview: false,
      missingItemsCheckStatus: missingCheckStatus,
      missingItemsCheckMessage: null,
      fulfilmentDelayCheckStatus: delayCheckStatus,
      fulfilmentDelayCheckMessage: null,
    };
  }
}
