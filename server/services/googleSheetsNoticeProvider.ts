import type {
  CustomerFulfilmentDelayNoticeDTO,
  CustomerMissingItemNoticeDTO,
  CustomerShipmentDTO,
  CustomerWarehouseNoticesSectionDTO,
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
    now?: Date;
  }): Promise<CustomerWarehouseNoticesSectionDTO>;
  isAccessLikelyConfigured(): Promise<boolean>;
  syncWithOAuthToken?(oauthAccessToken: string): Promise<SheetSyncResult | SheetSyncError>;
  clearSyncedCache?(): void;
}

const SHORTAGE_INDICATOR_REGEX =
  /\b(unable to locate the missing items|unable to locate|could not locate|short[- ]?shipped|shortage|missing items?|not available|out of stock|shortfall)\b/i;

const SA_TIMEZONE = 'Africa/Johannesburg';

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

export function extractSenderEmailAddress(rawFrom: string): string {
  const trimmed = (rawFrom || '').trim();
  const angle = trimmed.match(/<([^<>\s]+@[^<>\s]+)>/);
  if (angle) return angle[1].trim().toLowerCase();
  const bare = trimmed.match(/\b([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})\b/i);
  return bare ? bare[1].trim().toLowerCase() : '';
}

export function normalizeWarehouseBody(rawBody: string): string {
  return (rawBody || '')
    .replace(/\r\n/g, '\n')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d)\b[^>]*>/gi, '\n')
    .replace(/<(p|div|li|tr|h\d)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&ndash;|&mdash;|&#8211;|&#8212;/gi, '-')
    .replace(/&amp;/gi, '&')
    .replace(/[\u2012\u2013\u2014\u2015]/g, '-')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeSubjectForAlertMatch(rawSubject: string): string {
  let s = (rawSubject || '').trim();
  // Strip wrappers such as "Re: ", "Fwd: ", "[#918309] "
  for (let i = 0; i < 6; i++) {
    const next = s
      .replace(/^(?:re|fw|fwd)\s*:\s*/i, '')
      .replace(/^\[#?\d+\]\s*/i, '')
      .trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

/**
 * Parses reliable date/time from Sheet column D + optional quoted header time in Body.
 * Handles `dd/MM/yyyy` (without time), `dd/MM/yyyy HH:mm`, `yyyy-MM-dd`, ISO, or RFC dates.
 * Returns null when malformed so callers never fabricate a match from a broken date.
 */
export function parseReliableAlertTimestamp(
  rawDate: string,
  normalizedBody: string
): { calendarDaySa: string; sortMs: number; hasExplicitTime: boolean } | null {
  const trimmed = (rawDate || '').trim();
  if (!trimmed) return null;

  let calendarDaySa: string | null = null;
  let baseMs: number | null = null;
  let hasExplicitTime = false;

  const dmy = trimmed.match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/
  );
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    const year = Number(dmy[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (
      probe.getUTCFullYear() !== year ||
      probe.getUTCMonth() !== month - 1 ||
      probe.getUTCDate() !== day
    ) {
      return null;
    }
    const yyyy = String(year).padStart(4, '0');
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    calendarDaySa = `${yyyy}-${mm}-${dd}`;
    if (dmy[4] !== undefined && dmy[5] !== undefined) {
      const hh = Number(dmy[4]);
      const min = Number(dmy[5]);
      const ss = Number(dmy[6] || '0');
      if (hh > 23 || min > 59 || ss > 59) return null;
      hasExplicitTime = true;
      baseMs = Date.parse(
        `${yyyy}-${mm}-${dd}T${String(hh).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(ss).padStart(2, '0')}+02:00`
      );
    } else {
      baseMs = Date.parse(`${yyyy}-${mm}-${dd}T00:00:00+02:00`);
    }
  } else {
    const parsed = Date.parse(trimmed);
    if (Number.isNaN(parsed)) return null;
    baseMs = parsed;
    calendarDaySa = formatSaCalendarDay(new Date(parsed));
    hasExplicitTime = /\d{1,2}:\d{2}/.test(trimmed);
  }

  // Check if Body has a reliable original send time (e.g. "Sent: 05/12/2026 08:00" or "Date: ... 08:00")
  if (!hasExplicitTime && calendarDaySa) {
    const quotedTime = normalizedBody.match(
      /(?:sent|date|at)\s*[: ]\s*[^\n]*?\b(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(am|pm))?\b/i
    );
    if (quotedTime) {
      let hh = Number(quotedTime[1]);
      const min = Number(quotedTime[2]);
      const ss = Number(quotedTime[3] || '0');
      const ampm = quotedTime[4]?.toLowerCase();
      if (ampm === 'pm' && hh < 12) hh += 12;
      if (ampm === 'am' && hh === 12) hh = 0;
      if (hh <= 23 && min <= 59 && ss <= 59) {
        hasExplicitTime = true;
        baseMs = Date.parse(
          `${calendarDaySa}T${String(hh).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(ss).padStart(2, '0')}+02:00`
        );
      }
    }
  }

  if (baseMs === null || Number.isNaN(baseMs) || !calendarDaySa) return null;
  return { calendarDaySa, sortMs: baseMs, hasExplicitTime };
}

/**
 * Deterministic shipment-block parser for Missing Item warehouse notices (Brief Section 3).
 * - Filters column B (`From`) against approved senders.
 * - Segments each email strictly by `SHP-...` block so adjacent shipments (`F610`: J23919 & J23906)
 *   never cross-contaminate SKUs or quantities.
 * - Joins exact full SKU to the verified shipment's items list and validates positive integer qty.
 * - Deduplicates repeated/forwarded copies without summing quantities; flags conflicts for review.
 */
export function parseMissingItemNoticesFromRows(params: {
  rows: SheetEmailRow[];
  shipments: CustomerShipmentDTO[];
  allowedSenders: string[];
}): {
  missingItems: CustomerMissingItemNoticeDTO[];
  needsReview: boolean;
} {
  const allowedSet = new Set(params.allowedSenders.map((s) => s.trim().toLowerCase()));
  const shipmentByRef = new Map<string, CustomerShipmentDTO>();
  for (const s of params.shipments) {
    const ref = s.shipmentReference.trim().toUpperCase();
    if (/^SHP-[A-Z0-9-]+$/.test(ref)) {
      shipmentByRef.set(ref, s);
    }
  }

  if (shipmentByRef.size === 0) {
    return { missingItems: [], needsReview: false };
  }

  const evidenceByShpAndSku = new Map<
    string,
    {
      shipmentReference: string;
      sku: string;
      itemTitle: string;
      quantities: Set<number>;
      reportedAt: string | null;
    }
  >();
  let needsReview = false;

  for (const row of params.rows) {
    if (allowedSet.size > 0) {
      const fromEmail = extractSenderEmailAddress(row.from);
      if (!fromEmail || !allowedSet.has(fromEmail)) continue;
    }

    const body = normalizeWarehouseBody(row.body);
    if (!body || !SHORTAGE_INDICATOR_REGEX.test(body)) continue;

    // Split into shipment blocks starting at each SHP- reference boundary
    const shpMatches = Array.from(body.matchAll(/\b(SHP-[A-Z0-9-]+)\b/gi));
    if (shpMatches.length === 0) continue;

    for (let i = 0; i < shpMatches.length; i++) {
      const currentMatch = shpMatches[i];
      const shpRef = currentMatch[1].toUpperCase();
      const targetShipment = shipmentByRef.get(shpRef);
      if (!targetShipment) continue;

      const blockStart = currentMatch.index ?? 0;
      const nextBlockStart =
        i + 1 < shpMatches.length ? (shpMatches[i + 1].index ?? body.length) : body.length;
      const rawBlock = body.slice(blockStart, nextBlockStart);

      // Trim block before common email signature / disclaimer markers
      const signatureCut = rawBlock.search(
        /\n\s*(?:kind regards|regards|thanks|thank you|warm regards|please note|confidentiality|sent from|--\s*$)/i
      );
      const block = signatureCut > 0 ? rawBlock.slice(0, signatureCut).trim() : rawBlock.trim();

      // Skip blocks describing a canceled outbound rather than a missing SKU line
      if (/\b(?:cancel(?:led|ed)|outbound\s+cancel)/i.test(block) && !/\bSKU\b/i.test(block)) {
        continue;
      }

      // Extract SKU and QTY pairs inside THIS block (same line or across lines)
      const skuMatches = Array.from(
        block.matchAll(/\bSKU\s*[:#-]*\s*([A-Z0-9][A-Z0-9_-]{3,32})\b/gi)
      );
      if (skuMatches.length === 0) {
        // Fallback: check if any SKU (or shortSku) from this verified shipment appears in the SHP- block
        const directItemMatches = targetShipment.items.filter((item) => {
          const full = item.sku.trim().toUpperCase();
          const short = (item.shortSku || deriveShortSku(full) || '').trim().toUpperCase();
          const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const fullHit = full && new RegExp(`(?<![A-Z0-9])${escapeRe(full)}(?![A-Z0-9])`, 'i').test(block);
          const shortHit = short && new RegExp(`(?<![A-Z0-9])${escapeRe(short)}(?![A-Z0-9])`, 'i').test(block);
          return Boolean(fullHit || shortHit);
        });

        if (directItemMatches.length > 0) {
          const parsedDate = parseReliableAlertTimestamp(row.date, body);
          const reportedAt = parsedDate
            ? new Date(parsedDate.sortMs).toISOString()
            : row.date.trim() || null;
          for (const matchedItem of directItemMatches) {
            const skuToken = matchedItem.sku.trim().toUpperCase();
            const qtyMatch = block.match(/\b(?:QTY|QUANTITY)\s*[:#-]*\s*(\d+)\b/i);
            const parsedQty = qtyMatch ? Number.parseInt(qtyMatch[1], 10) : 1;
            if (!Number.isInteger(parsedQty) || parsedQty <= 0 || parsedQty > matchedItem.quantity) {
              needsReview = true;
              continue;
            }
            const key = `${shpRef}::${skuToken}`;
            const existing = evidenceByShpAndSku.get(key);
            if (!existing) {
              evidenceByShpAndSku.set(key, {
                shipmentReference: shpRef,
                sku: matchedItem.sku,
                itemTitle: matchedItem.title,
                quantities: new Set([parsedQty]),
                reportedAt,
              });
            } else {
              existing.quantities.add(parsedQty);
            }
          }
          continue;
        }

        // Explicit shortage mention on this SHP- block without parseable SKU requires review
        if (/\b(?:missing|unable to locate|could not locate|shortage)\b/i.test(block)) {
          needsReview = true;
        }
        continue;
      }

      for (let k = 0; k < skuMatches.length; k++) {
        const skuToken = skuMatches[k][1].trim().toUpperCase();
        if (skuToken === shpRef || skuToken.startsWith('SHP-')) continue;

        const subStart = skuMatches[k].index ?? 0;
        const subEnd =
          k + 1 < skuMatches.length ? (skuMatches[k + 1].index ?? block.length) : block.length;
        const skuSlice = block.slice(subStart, subEnd);

        const qtyMatch = skuSlice.match(/\b(?:QTY|QUANTITY)\s*[:#-]*\s*(\d+)\b/i);
        const parsedQty = qtyMatch ? Number.parseInt(qtyMatch[1], 10) : 1;
        if (!Number.isInteger(parsedQty) || parsedQty <= 0) {
          needsReview = true;
          continue;
        }

        // Exact full SKU join against this verified shipment's items
        const matchedItem = targetShipment.items.find(
          (item) => item.sku.trim().toUpperCase() === skuToken
        );
        if (!matchedItem) {
          needsReview = true;
          continue;
        }
        if (parsedQty > matchedItem.quantity) {
          needsReview = true;
          continue;
        }

        const key = `${shpRef}::${skuToken}`;
        const existing = evidenceByShpAndSku.get(key);
        const parsedDate = parseReliableAlertTimestamp(row.date, body);
        const reportedAt = parsedDate
          ? new Date(parsedDate.sortMs).toISOString()
          : row.date.trim() || null;

        if (!existing) {
          evidenceByShpAndSku.set(key, {
            shipmentReference: shpRef,
            sku: matchedItem.sku,
            itemTitle: matchedItem.title,
            quantities: new Set([parsedQty]),
            reportedAt,
          });
        } else {
          // Deduplicate identical forwarded/quoted copies; track differing quantities as conflict
          existing.quantities.add(parsedQty);
        }
      }
    }
  }

  const missingItems: CustomerMissingItemNoticeDTO[] = [];
  for (const entry of evidenceByShpAndSku.values()) {
    if (entry.quantities.size !== 1) {
      needsReview = true;
      continue;
    }
    const qty = Array.from(entry.quantities)[0];
    missingItems.push({
      shipmentReference: entry.shipmentReference,
      sku: entry.sku,
      shortSku: deriveShortSku(entry.sku),
      itemTitle: entry.itemTitle,
      quantity: qty,
      noticeSummary: `Confirmed missing from parcel ${entry.shipmentReference}: ${qty} × ${entry.sku}`,
      reportedAt: entry.reportedAt,
    });
  }

  return { missingItems, needsReview };
}

/**
 * Deterministic Unfulfilled Alert parser (Brief Section 3).
 * - Filters strictly to today's South African calendar day (`Africa/Johannesburg`).
 * - Matches subject prefix `IMPORTANT | Jeep Apparel South Africa:` (after stripping Re:/[#id] wrappers).
 * - Selects newest qualifying alert for today; fails closed (unavailable/needsReview) if ambiguous or malformed.
 * - Segments Body on exact order boundaries and requires exact `status: UNFULFILLED` (never `FULFILLMENT_NOT_REQUIRED`).
 * - Suppresses delay ONLY when ParcelNinja shipments verifiably cover fulfilment of the whole order.
 */
function parsePlacedOrPaidDate(
  matchedBlock: string,
  fallbackIso?: string | null
): { paidDateIso: string; paidDateLabel: string; saDay: string } | null {
  let parsedMs: number | null = null;
  const placedMatch = matchedBlock.match(
    /\b(?:placed|paid|ordered|payment(?:\s+date)?)\s*[:\-]?\s*(\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{4})\b/i
  );
  if (placedMatch) {
    const raw = placedMatch[1].trim();
    const dmy = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (dmy) {
      const dd = dmy[1].padStart(2, '0');
      const mm = dmy[2].padStart(2, '0');
      const yyyy = dmy[3];
      const ms = Date.parse(`${yyyy}-${mm}-${dd}T12:00:00+02:00`);
      if (!Number.isNaN(ms)) parsedMs = ms;
    } else {
      const ms = Date.parse(raw.includes('T') ? raw : `${raw} 12:00:00 UTC`);
      if (!Number.isNaN(ms)) parsedMs = ms;
    }
  }

  if (parsedMs === null && fallbackIso) {
    const ms = Date.parse(fallbackIso);
    if (!Number.isNaN(ms)) parsedMs = ms;
  }

  if (parsedMs === null) return null;
  const dateObj = new Date(parsedMs);
  const saDay = formatSaCalendarDay(dateObj);
  const paidDateLabel = new Intl.DateTimeFormat('en-ZA', {
    timeZone: SA_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(dateObj);

  return {
    paidDateIso: dateObj.toISOString(),
    paidDateLabel,
    saDay,
  };
}

export function countWorkingDaysSinceSaDay(fromSaDay: string, now: Date): number | null {
  const fromMatch = fromSaDay.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const todaySa = formatSaCalendarDay(now);
  const toMatch = todaySa.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!fromMatch || !toMatch) return null;

  const cursor = new Date(
    Date.UTC(Number(fromMatch[1]), Number(fromMatch[2]) - 1, Number(fromMatch[3]))
  );
  const end = new Date(Date.UTC(Number(toMatch[1]), Number(toMatch[2]) - 1, Number(toMatch[3])));
  if (cursor >= end) return 0;

  let workingDays = 0;
  let guard = 0;
  while (cursor < end && guard < 3650) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const dow = cursor.getUTCDay();
    if (dow >= 1 && dow <= 5) {
      workingDays++;
    }
    guard++;
  }
  return workingDays;
}

export function parseFulfilmentDelayNoticeFromRows(params: {
  rows: SheetEmailRow[];
  orderNumber: string;
  shipments: CustomerShipmentDTO[];
  missingItems: CustomerMissingItemNoticeDTO[];
  allowedSenders: string[];
  paidDateIso?: string | null;
  now?: Date;
}): {
  status: 'available' | 'empty' | 'unavailable';
  notice: CustomerFulfilmentDelayNoticeDTO | null;
  needsReview: boolean;
} {
  const allowedSet = new Set(params.allowedSenders.map((s) => s.trim().toLowerCase()));
  const todaySa = formatSaCalendarDay(params.now || new Date());
  const targetOrder = params.orderNumber.trim().toUpperCase().replace(/^#/, '');

  type QualifyingAlert = {
    sortMs: number;
    hasExplicitTime: boolean;
    calendarDaySa: string;
    body: string;
    dedupeHash: string;
  };

  const todayAlerts: QualifyingAlert[] = [];

  for (const row of params.rows) {
    if (allowedSet.size > 0) {
      const fromEmail = extractSenderEmailAddress(row.from);
      if (!fromEmail || !allowedSet.has(fromEmail)) continue;
    }

    const normSubj = normalizeSubjectForAlertMatch(row.subject);
    if (!/^IMPORTANT\s*\|\s*Jeep Apparel South Africa\s*:/i.test(normSubj)) {
      continue;
    }

    const body = normalizeWarehouseBody(row.body);
    const parsedTime = parseReliableAlertTimestamp(row.date, body);
    if (!parsedTime) {
      // Malformed date on a matching-subject alert
      const likelyToday = row.date.includes(todaySa) || body.includes(todaySa);
      if (likelyToday) {
        return { status: 'unavailable', notice: null, needsReview: true };
      }
      continue;
    }

    if (parsedTime.calendarDaySa !== todaySa) {
      continue;
    }

    todayAlerts.push({
      sortMs: parsedTime.sortMs,
      hasExplicitTime: parsedTime.hasExplicitTime,
      calendarDaySa: parsedTime.calendarDaySa,
      body,
      dedupeHash: `${parsedTime.sortMs}::${body}`,
    });
  }

  if (todayAlerts.length === 0) {
    return { status: 'empty', notice: null, needsReview: false };
  }

  // Deduplicate identical copies
  const uniqueAlerts = Array.from(
    new Map(todayAlerts.map((a) => [a.dedupeHash, a])).values()
  );

  // If multiple distinct same-day alerts lack explicit timestamps, cannot safely order them -> unavailable/needsReview
  if (uniqueAlerts.length > 1 && uniqueAlerts.some((a) => !a.hasExplicitTime)) {
    return { status: 'unavailable', notice: null, needsReview: true };
  }

  uniqueAlerts.sort((a, b) => b.sortMs - a.sortMs);
  const newest = uniqueAlerts[0];

  // Check for conflicting ties at exact same timestamp
  if (uniqueAlerts.length > 1 && uniqueAlerts[1].sortMs === newest.sortMs) {
    return { status: 'unavailable', notice: null, needsReview: true };
  }

  // Validate newest alert isn't malformed (must contain recognizable order/status lines)
  if (!newest.body || !/\bstatus\s*:/i.test(newest.body)) {
    return { status: 'unavailable', notice: null, needsReview: true };
  }

  // Segment on exact order block boundaries (e.g. "J23128" or "#J23128")
  const orderHeaderRegex = /(?:^|\n)\s*(?:#?([A-Z]{1,4}\d{3,10}))\b/g;
  const matches = Array.from(newest.body.matchAll(orderHeaderRegex));
  let matchedBlock: string | null = null;

  for (let i = 0; i < matches.length; i++) {
    const candidateOrder = matches[i][1].toUpperCase();
    if (candidateOrder !== targetOrder) continue;
    const start = matches[i].index ?? 0;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? newest.body.length) : newest.body.length;
    matchedBlock = newest.body.slice(start, end);
    break;
  }

  if (!matchedBlock) {
    return { status: 'empty', notice: null, needsReview: false };
  }

  // Exact status: UNFULFILLED match (explicitly excludes FULFILLMENT_NOT_REQUIRED)
  const statusMatch = matchedBlock.match(/\bstatus\s*:\s*([A-Z0-9_]+)\b/i);
  if (!statusMatch) {
    return { status: 'unavailable', notice: null, needsReview: true };
  }

  const exactStatus = statusMatch[1].trim().toUpperCase();
  if (exactStatus === 'FULFILLMENT_NOT_REQUIRED' || exactStatus !== 'UNFULFILLED') {
    return { status: 'empty', notice: null, needsReview: false };
  }

  // Suppress ONLY when newer ParcelNinja fulfilment evidence covers the whole order
  // (at least 1 shipment, ALL shipments delivered or in courier transit, and no missing item notice)
  const wholeOrderFulfilled =
    params.shipments.length > 0 &&
    params.missingItems.length === 0 &&
    params.shipments.every((s) =>
      ['DELIVERED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY'].includes(s.shipmentStatus)
    );

  if (wholeOrderFulfilled) {
    return {
      status: 'empty',
      notice: null,
      needsReview: false,
    };
  }

  const now = params.now || new Date();
  const paidInfo = parsePlacedOrPaidDate(matchedBlock, params.paidDateIso);
  const workingDaysElapsed = paidInfo ? countWorkingDaysSinceSaDay(paidInfo.saDay, now) : null;
  const moreThanThreeWorkingDays =
    workingDaysElapsed !== null ? workingDaysElapsed > 3 : false;

  return {
    status: 'available',
    notice: {
      alertDate: newest.calendarDaySa,
      alertTimestampIso: new Date(newest.sortMs).toISOString(),
      statusLabel: 'UNFULFILLED',
      summary: `Order ${targetOrder} is noted to be UNFULFILLED on the ${newest.calendarDaySa} warehouse alert.`,
      suppressedByFulfilment: false,
      paidDateIso: paidInfo?.paidDateIso || null,
      paidDateLabel: paidInfo?.paidDateLabel || null,
      workingDaysElapsed,
      moreThanThreeWorkingDays,
    },
    needsReview: false,
  };
}

/**
 * Read-only Google Sheets warehouse notice provider.
 * Uses `spreadsheets.get` (tab title lookup by gid) + `values.get` with scope `spreadsheets.readonly`.
 * Never uses a downloaded service-account key file and never sends raw sheet rows to the browser.
 */
export class GoogleSheetsNoticeProvider implements WarehouseNoticeProvider {
  private readonly config: StoreIntegrationConfig;
  private cachedTabTitle: { title: string; expiresAtMs: number } | null = null;
  private syncedRowsCache: {
    rows: SheetEmailRow[];
    tabTitle: string;
    headersVerified: boolean;
    syncedAtIso: string;
    expiresAtMs: number;
  } | null = null;

  constructor(config: StoreIntegrationConfig) {
    this.config = config;
  }

  private hasValidSyncedRows(): boolean {
    return Boolean(this.syncedRowsCache && this.syncedRowsCache.expiresAtMs > Date.now());
  }

  public clearSyncedCache(): void {
    this.syncedRowsCache = null;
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
    if (!this.config.warehouseSheetId) return false;
    if (this.hasValidSyncedRows()) return true;
    const token = await this.getReadOnlyAccessToken();
    if (!token) return false;
    try {
      const title = await this.resolveTabTitle(token);
      return Boolean(title);
    } catch {
      return false;
    }
  }

  private async resolveTabTitle(accessToken: string): Promise<string> {
    if (this.cachedTabTitle && this.cachedTabTitle.expiresAtMs > Date.now()) {
      return this.cachedTabTitle.title;
    }

    const sheetId = encodeURIComponent(this.config.warehouseSheetId);
    const res = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=sheets(properties(sheetId,title))`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(8_000),
      }
    );
    if (!res.ok) {
      const err = new Error(`Sheets metadata lookup returned HTTP ${res.status}.`) as Error & {
        httpStatus?: number;
      };
      err.httpStatus = res.status;
      throw err;
    }

    const body = (await res.json()) as {
      sheets?: Array<{ properties?: { sheetId?: number; title?: string } }>;
    };
    const match = (body.sheets || []).find(
      (s) => Number(s.properties?.sheetId) === this.config.warehouseSheetGid
    );
    const title = match?.properties?.title?.trim();
    if (!title) {
      throw new Error(`Spreadsheet tab gid ${this.config.warehouseSheetGid} not found.`);
    }
    this.cachedTabTitle = { title, expiresAtMs: Date.now() + 10 * 60_000 };
    return title;
  }

  private async fetchSheetRowsWithMeta(accessToken: string): Promise<{
    tabTitle: string;
    headersVerified: boolean;
    rows: SheetEmailRow[];
  }> {
    const tabTitle = await this.resolveTabTitle(accessToken);
    const sheetId = encodeURIComponent(this.config.warehouseSheetId);
    const escapedTab = tabTitle.replace(/'/g, "''");
    const range = encodeURIComponent(`'${escapedTab}'!A1:F`);
    const res = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10_000),
      }
    );
    if (!res.ok) {
      const err = new Error(`Sheets values.get returned HTTP ${res.status}.`) as Error & {
        httpStatus?: number;
      };
      err.httpStatus = res.status;
      throw err;
    }

    const data = (await res.json()) as { values?: string[][] };
    const values = data.values || [];
    if (values.length === 0) {
      return { tabTitle, headersVerified: false, rows: [] };
    }

    const expectedHeaders = ['id', 'from', 'to', 'date', 'subject', 'body'];
    const header = values[0].map((h) => String(h || '').trim().toLowerCase());
    const headersVerified =
      header.length >= expectedHeaders.length &&
      expectedHeaders.every((name, i) => header[i] === name);

    if (values.length < 2) {
      return { tabTitle, headersVerified, rows: [] };
    }

    const idx = (name: string, fallback: number) => {
      const i = header.indexOf(name);
      return i >= 0 ? i : fallback;
    };
    const idIdx = idx('id', 0);
    const fromIdx = idx('from', 1);
    const toIdx = idx('to', 2);
    const dateIdx = idx('date', 3);
    const subjIdx = idx('subject', 4);
    const bodyIdx = idx('body', 5);

    const rows = values.slice(1).map((row) => ({
      id: String(row[idIdx] || ''),
      from: String(row[fromIdx] || ''),
      to: String(row[toIdx] || ''),
      date: String(row[dateIdx] || ''),
      subject: String(row[subjIdx] || ''),
      body: String(row[bodyIdx] || ''),
    }));

    return { tabTitle, headersVerified, rows };
  }

  public async syncWithOAuthToken(
    oauthAccessToken: string
  ): Promise<SheetSyncResult | SheetSyncError> {
    if (!this.config.warehouseSheetId) {
      return { ok: false, status: 500, error: 'Warehouse sheet ID is not configured.' };
    }
    const token = oauthAccessToken.trim();
    if (!token) {
      return { ok: false, status: 401, error: 'Missing Google OAuth access token.' };
    }
    try {
      const { tabTitle, headersVerified, rows } = await this.fetchSheetRowsWithMeta(token);
      if (!headersVerified) {
        return {
          ok: false,
          status: 422,
          error: 'Spreadsheet tab A1:F1 does not match expected columns (ID, From, To, Date, Subject, Body).',
        };
      }
      const syncedAtIso = new Date().toISOString();
      this.syncedRowsCache = {
        rows,
        tabTitle,
        headersVerified,
        syncedAtIso,
        expiresAtMs: Date.now() + 30 * 60_000,
      };
      return {
        ok: true,
        tabTitle,
        headersVerified,
        rowCount: rows.length,
        syncedAtIso,
      };
    } catch (err) {
      const httpStatus = (err as { httpStatus?: number }).httpStatus;
      return {
        ok: false,
        status: httpStatus === 401 || httpStatus === 403 || httpStatus === 404 ? httpStatus : 502,
        error:
          httpStatus === 401 || httpStatus === 403
            ? 'Google account lacks permission or Sheets access returned unauthorized.'
            : 'Could not read Google Sheet right now.',
      };
    }
  }

  public async getNoticesForVerifiedOrder(params: {
    orderNumber: string;
    shipments: CustomerShipmentDTO[];
    paidDateIso?: string | null;
    now?: Date;
  }): Promise<CustomerWarehouseNoticesSectionDTO> {
    if (!this.config.warehouseSheetId) {
      return {
        meta: {
          sourceName: 'Warehouse Notices',
          status: 'unavailable',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: 'Warehouse notice sheet is not configured.',
          demoMode: false,
        },
        missingItems: [],
        fulfilmentDelay: null,
        needsReview: false,
      };
    }

    let rows: SheetEmailRow[] | null = null;
    let servedFromSyncedCache = false;

    const accessToken = await this.getReadOnlyAccessToken();
    if (accessToken) {
      try {
        const fetched = await this.fetchSheetRowsWithMeta(accessToken);
        rows = fetched.rows;
      } catch {
        // Fall through to authorized OAuth sync cache if available
      }
    }

    if (rows === null && this.hasValidSyncedRows() && this.syncedRowsCache) {
      rows = this.syncedRowsCache.rows;
      servedFromSyncedCache = true;
    }

    if (rows === null) {
      return {
        meta: {
          sourceName: 'Warehouse Notices',
          status: 'unavailable',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: 'Warehouse notice sheet lookup is temporarily unavailable.',
          demoMode: false,
        },
        missingItems: [],
        fulfilmentDelay: null,
        needsReview: false,
      };
    }

    try {
      // Step 1: Search Column F for SHP- shipment missing-item SKU notices
      const missingParsed = parseMissingItemNoticesFromRows({
        rows,
        shipments: params.shipments,
        allowedSenders: this.config.warehouseAllowedSenders,
      });

      // Step 2: Search Column F for order number inside UNFULFILLED alert emails
      const delayParsed = parseFulfilmentDelayNoticeFromRows({
        rows,
        orderNumber: params.orderNumber,
        shipments: params.shipments,
        missingItems: missingParsed.missingItems,
        allowedSenders: this.config.warehouseAllowedSenders,
        paidDateIso: params.paidDateIso,
        now: params.now,
      });

      const needsReview = missingParsed.needsReview || delayParsed.needsReview;
      const hasAnyNotice =
        missingParsed.missingItems.length > 0 || delayParsed.notice !== null;

      if (delayParsed.status === 'unavailable' && !hasAnyNotice) {
        return {
          meta: {
            sourceName: 'Warehouse Notices',
            status: 'unavailable',
            lastUpdatedAt: null,
            servedFromCache: servedFromSyncedCache,
            statusMessage:
              'Warehouse fulfilment alert data could not be safely verified right now.',
            demoMode: false,
          },
          missingItems: missingParsed.missingItems,
          fulfilmentDelay: null,
          needsReview: true,
        };
      }

      return {
        meta: {
          sourceName: 'Warehouse Notices',
          status: hasAnyNotice ? 'available' : 'empty',
          lastUpdatedAt: new Date().toISOString(),
          servedFromCache: servedFromSyncedCache,
          statusMessage: hasAnyNotice
            ? 'Verified warehouse notice(s) found.'
            : 'No missing-item or fulfilment delay notice found for this order.',
          demoMode: false,
        },
        missingItems: missingParsed.missingItems,
        fulfilmentDelay: delayParsed.notice,
        needsReview,
      };
    } catch {
      return {
        meta: {
          sourceName: 'Warehouse Notices',
          status: 'unavailable',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: 'Warehouse notice sheet lookup is temporarily unavailable.',
          demoMode: false,
        },
        missingItems: [],
        fulfilmentDelay: null,
        needsReview: false,
      };
    }
  }
}
