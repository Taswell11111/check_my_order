import type {
  CustomerFreshdeskNoticeSectionDTO,
  CustomerShipmentNoticeDTO,
  CustomerSupportReplyDTO,
} from '../../src/types/portal.ts';
import type { StoreIntegrationConfig } from '../config/storeConfig.ts';
import type { SecretManagerService } from './secretManager.ts';

export interface FreshdeskNoticeProvider {
  getNoticesForVerifiedShipments(
    shipmentReferences: string[]
  ): Promise<CustomerFreshdeskNoticeSectionDTO>;
  resolvePublicSupportEmail(): Promise<string | null>;
  lookupSupportReplyForVerifiedCustomer(params: {
    customerEmail: string | null;
    orderNumber: string;
    shipmentReferences: string[];
  }): Promise<CustomerSupportReplyDTO>;
  verifyOrderOwnershipViaFreshdesk(params: {
    orderNumber: string;
    email: string;
  }): Promise<boolean>;
}

const EMAIL_REDACT_REGEX = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_REDACT_REGEX = /(?<![A-Z0-9-])(\+?\d[\d\s()-]{7,}\d)(?![A-Z0-9-])/gi;

/**
 * Deterministic SKU & partial-delivery notice parser.
 * Extracts SKUs explicitly present in ticket body / public conversations without using AI.
 */
export function extractUnavailableSkusAndNotice(
  text: string,
  shipmentRef: string
): {
  partialDeliveryDetected: boolean;
  unavailableSkus: string[];
  sanitizedExcerpt: string;
} {
  const cleanText = text
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const lower = cleanText.toLowerCase();
  const partialDeliveryDetected =
    /\b(partial|partially delivered|short[- ]?shipped|not available|unavailable|out of stock|oos|not included|missing|unable to locate|could not locate|excluded|shortfall)\b/i.test(
      lower
    );

  const skuCandidates = new Set<string>();
  const upperShipmentRef = shipmentRef.toUpperCase();

  // Pattern 1: Explicit SKU labels (e.g., "SKU: ABC123", "SKU A056-J1871113", "SKU #JP-1234")
  const explicitSkuRegex = /\bSKU[:\s#-]*([A-Z0-9][A-Z0-9_-]{3,24})\b/gi;
  let match: RegExpExecArray | null;
  while ((match = explicitSkuRegex.exec(cleanText)) !== null) {
    const candidate = match[1].toUpperCase();
    if (candidate !== upperShipmentRef && !candidate.startsWith('SHP-')) {
      skuCandidates.add(candidate);
    }
  }

  // Pattern 2: Jeep / Bounty SKU style codes (e.g., JP-FJ-OLV-L or A056-J1871113)
  const knownSkuCodeRegex = /\b((?:JP-[A-Z0-9-]{3,24})|(?:[A-Z]\d{2,4}-[A-Z0-9-]{3,20}))\b/g;
  while ((match = knownSkuCodeRegex.exec(cleanText.toUpperCase())) !== null) {
    const candidate = match[1];
    if (candidate !== upperShipmentRef && !candidate.startsWith('SHP-')) {
      skuCandidates.add(candidate);
    }
  }

  // Redact PII before returning customer-safe excerpt while preserving SHP- and SKU tokens
  const preservedTokens: string[] = [];
  const withPlaceholders = cleanText.replace(/\b(SHP-[A-Z0-9-]+)\b/gi, (tok) => {
    const idx = preservedTokens.length;
    preservedTokens.push(tok);
    return `__PRESERVED_TOK_${idx}__`;
  });

  const redacted = withPlaceholders
    .replace(EMAIL_REDACT_REGEX, '[redacted-email]')
    .replace(PHONE_REDACT_REGEX, '[redacted-phone]')
    .replace(/__PRESERVED_TOK_(\d+)__/g, (_, i) => preservedTokens[Number(i)] || '');

  const excerpt =
    redacted.length > 320 ? `${redacted.slice(0, 317).trim()}...` : redacted;

  return {
    partialDeliveryDetected,
    unavailableSkus: Array.from(skuCandidates),
    sanitizedExcerpt: excerpt,
  };
}

/**
 * Read-only Freshdesk notice provider scoped strictly to Group ID 24000009265
 * (eComplete Customer Service Team).
 *
 * Security & data rules:
 * - Never exposes raw Freshdesk tickets, requester PII, agent identities, or private notes (private === true).
 * - Resolves tickets strictly via verified SHP- shipment references derived from the authorised order.
 * - Never fabricates fake tickets when Freshdesk credentials are missing.
 */
export class LiveFreshdeskNoticeProvider implements FreshdeskNoticeProvider {
  private readonly config: StoreIntegrationConfig;
  private readonly secretManager: SecretManagerService;
  private cachedEmailConfigs: {
    fetchedAtMs: number;
    configs: Array<{
      id: number;
      group_id?: number | null;
      reply_email?: string;
      to_email?: string;
      name?: string;
    }>;
  } | null = null;

  constructor(config: StoreIntegrationConfig, secretManager: SecretManagerService) {
    this.config = config;
    this.secretManager = secretManager;
  }

  private async fetchFreshdeskJson<T>(path: string, apiKey: string): Promise<T> {
    const domain = this.config.freshdeskDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const authHeader = `Basic ${Buffer.from(`${apiKey}:X`).toString('base64')}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);

    const res = await fetch(`https://${domain}/api/v2${path}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: authHeader,
      },
      signal: controller.signal,
    });
    clearTimeout(timeout);

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('text/html')) {
      throw new Error('Freshdesk returned HTML instead of JSON.');
    }

    if (!res.ok) {
      throw new Error(`Freshdesk returned HTTP ${res.status}.`);
    }

    return (await res.json()) as T;
  }

  public async getNoticesForVerifiedShipments(
    shipmentReferences: string[]
  ): Promise<CustomerFreshdeskNoticeSectionDTO> {
    const normalizedRefs = Array.from(
      new Set(
        shipmentReferences
          .map((s) => s.trim().toUpperCase())
          .filter((s) => /^SHP-[A-Z0-9-]+$/i.test(s))
      )
    );

    if (normalizedRefs.length === 0) {
      return {
        meta: {
          sourceName: 'Freshdesk',
          status: 'empty',
          lastUpdatedAt: new Date().toISOString(),
          servedFromCache: false,
          statusMessage:
            'No SHP- shipment reference is linked to this order yet to check eComplete Customer Service Team notices.',
          demoMode: false,
        },
        notices: [],
      };
    }

    const apiKey = await this.secretManager.getFreshdeskApiKey();
    if (!apiKey) {
      return {
        meta: {
          sourceName: 'Freshdesk',
          status: 'unavailable',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage:
            'Freshdesk eComplete Customer Service Team (group 24000009265) lookup is not configured on this server (FRESHDESK_API_KEY missing).',
          demoMode: false,
        },
        notices: [],
      };
    }

    const targetGroupId = this.config.freshdeskCsGroupId;
    const notices: CustomerShipmentNoticeDTO[] = [];

    // Fetch tickets in Group 24000009265 across up to 10 search pages (30/page)
    const groupTickets: Array<{
      id: number;
      group_id?: number | null;
      subject?: string;
      description?: string;
      description_text?: string;
      custom_fields?: Record<string, unknown>;
      updated_at?: string;
    }> = [];

    for (let page = 1; page <= 10; page++) {
      const query = encodeURIComponent(`"group_id:${targetGroupId}"`);
      const searchRes = await this.fetchFreshdeskJson<{
        results?: Array<{
          id: number;
          group_id?: number | null;
          subject?: string;
          description?: string;
          description_text?: string;
          custom_fields?: Record<string, unknown>;
          updated_at?: string;
        }>;
      }>(`/search/tickets?query=${query}&page=${page}`, apiKey);

      const pageResults = searchRes.results || [];
      for (const t of pageResults) {
        if (Number(t.group_id) === targetGroupId) {
          groupTickets.push(t);
        }
      }
      if (pageResults.length < 30) break;
    }

    for (const shpRef of normalizedRefs) {
      for (const ticket of groupTickets) {
        const customFieldsText = ticket.custom_fields
          ? Object.values(ticket.custom_fields)
              .filter((v) => v !== null && v !== undefined)
              .join(' ')
          : '';
        const baseText = `${ticket.subject || ''} ${ticket.description_text || ticket.description || ''} ${customFieldsText}`;

        if (!baseText.toUpperCase().includes(shpRef)) {
          continue;
        }

        let publicConversationsText = '';
        try {
          const conversations = await this.fetchFreshdeskJson<
            Array<{
              id: number;
              private?: boolean;
              body_text?: string;
              body?: string;
            }>
          >(`/tickets/${ticket.id}/conversations`, apiKey);

          publicConversationsText = (conversations || [])
            .filter((c) => c.private !== true)
            .map((c) => c.body_text || c.body || '')
            .join(' ');
        } catch {
          // Preserve base ticket description if conversations fail
        }

        const combinedPublicText = `${baseText} ${publicConversationsText}`;
        const parsed = extractUnavailableSkusAndNotice(combinedPublicText, shpRef);
        notices.push({
          ticketReference: `#${ticket.id}`,
          groupName: 'eComplete Customer Service Team',
          shipmentReference: shpRef,
          partialDeliveryDetected: parsed.partialDeliveryDetected,
          unavailableSkus: parsed.unavailableSkus,
          customerSafeSummary:
            parsed.sanitizedExcerpt ||
            'A shipment notice exists for this parcel in eComplete Customer Service Team.',
          lastUpdatedAt: ticket.updated_at || new Date().toISOString(),
        });
      }
    }

    if (notices.length === 0) {
      return {
        meta: {
          sourceName: 'Freshdesk',
          status: 'empty',
          lastUpdatedAt: new Date().toISOString(),
          servedFromCache: false,
          statusMessage:
            'No partial-delivery or unavailable-item notice found in eComplete Customer Service Team (group 24000009265) for this shipment.',
          demoMode: false,
        },
        notices: [],
      };
    }

    return {
      meta: {
        sourceName: 'Freshdesk',
        status: 'available',
        lastUpdatedAt: notices.map((n) => n.lastUpdatedAt).sort().at(-1) || null,
        servedFromCache: false,
        statusMessage: 'Read-only notice from eComplete Customer Service Team.',
        demoMode: false,
      },
      notices,
    };
  }

  private async getFreshdeskEmailConfigs(apiKey: string) {
    if (this.cachedEmailConfigs && Date.now() - this.cachedEmailConfigs.fetchedAtMs < 10 * 60_000) {
      return this.cachedEmailConfigs.configs;
    }
    try {
      const configs = await this.fetchFreshdeskJson<
        Array<{
          id: number;
          group_id?: number | null;
          reply_email?: string;
          to_email?: string;
          name?: string;
        }>
      >('/email_configs', apiKey);
      const list = Array.isArray(configs) ? configs : [];
      this.cachedEmailConfigs = { fetchedAtMs: Date.now(), configs: list };
      return list;
    } catch {
      return [];
    }
  }

  private pickJeepSafeSupportEmail(
    configs: Array<{
      id: number;
      group_id?: number | null;
      reply_email?: string;
      to_email?: string;
      name?: string;
    }>,
    preferredConfigId?: number | null
  ): string | null {
    const isOtherBrand = (val?: string | null) =>
      Boolean(val && /\b(diesel|reebok)\b/i.test(val));

    if (preferredConfigId) {
      const byId = configs.find((c) => Number(c.id) === Number(preferredConfigId));
      const candidate = byId?.reply_email || byId?.to_email;
      if (candidate && !isOtherBrand(candidate) && !isOtherBrand(byId?.name)) {
        return candidate.trim();
      }
    }

    const byJeepGroup = configs.find(
      (c) => Number(c.group_id) === this.config.freshdeskJeepGroupId
    );
    const groupEmail = byJeepGroup?.reply_email || byJeepGroup?.to_email;
    if (groupEmail && !isOtherBrand(groupEmail) && !isOtherBrand(byJeepGroup?.name)) {
      return groupEmail.trim();
    }

    const byJeepName = configs.find((c) => {
      const text = `${c.name || ''} ${c.reply_email || ''} ${c.to_email || ''}`;
      return /jeep/i.test(text) && !isOtherBrand(text);
    });
    return (byJeepName?.reply_email || byJeepName?.to_email || '').trim() || null;
  }

  public async resolvePublicSupportEmail(): Promise<string | null> {
    if (this.config.supportEmail) {
      return this.config.supportEmail;
    }
    const apiKey = await this.secretManager.getFreshdeskApiKey();
    if (!apiKey) return null;
    const configs = await this.getFreshdeskEmailConfigs(apiKey);
    return this.pickJeepSafeSupportEmail(configs);
  }

  public async lookupSupportReplyForVerifiedCustomer(params: {
    customerEmail: string | null;
    orderNumber: string;
    shipmentReferences: string[];
  }): Promise<CustomerSupportReplyDTO> {
    const buildMailto = (supportEmail: string | null, ticketNumber: string | null) => {
      const subject = ticketNumber
        ? `Re: Jeep Apparel Order ${params.orderNumber} [${ticketNumber}]`
        : `Jeep Apparel Order ${params.orderNumber} — Support Request`;
      const bodyLines = [
        `Order number: ${params.orderNumber}`,
        ticketNumber ? `Freshdesk ticket: ${ticketNumber}` : null,
        '',
        'Hi Jeep Apparel Support Team,',
        '',
      ]
        .filter((l): l is string => l !== null)
        .join('\n');

      return `mailto:${supportEmail || ''}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(bodyLines)}`;
    };

    const apiKey = await this.secretManager.getFreshdeskApiKey();
    const resolvedFallbackEmail = await this.resolvePublicSupportEmail();

    if (!apiKey || !params.customerEmail) {
      return {
        status: 'unavailable',
        ticketNumber: null,
        supportEmail: resolvedFallbackEmail,
        mailtoHref: buildMailto(resolvedFallbackEmail, null),
      };
    }

    const allowedGroups = new Set<number>([
      this.config.freshdeskJeepGroupId,
      this.config.freshdeskCsGroupId,
    ]);
    const disallowedOtherBrandGroups = new Set<number>([24000009010, 24000009035]); // Diesel / Reebok

    try {
      const normalizedEmail = params.customerEmail.trim().toLowerCase();
      type RawTicket = {
        id: number;
        group_id?: number | null;
        email_config_id?: number | null;
        subject?: string;
        updated_at?: string;
        created_at?: string;
      };

      const fetchTicketsForEmail = async (): Promise<RawTicket[]> => {
        try {
          const direct = await this.fetchFreshdeskJson<RawTicket[]>(
            `/tickets?email=${encodeURIComponent(normalizedEmail)}`,
            apiKey
          );
          if (Array.isArray(direct)) return direct;
        } catch (err) {
          // If Freshdesk returns 404 for unknown email, treat as empty; otherwise try contacts -> requester_id fallback
          const msg = err instanceof Error ? err.message : '';
          if (msg.includes('HTTP 404')) return [];
          try {
            const contacts = await this.fetchFreshdeskJson<Array<{ id: number }>>(
              `/contacts?email=${encodeURIComponent(normalizedEmail)}`,
              apiKey
            );
            const contactId = Array.isArray(contacts) ? contacts[0]?.id : undefined;
            if (!contactId) return [];
            const byRequester = await this.fetchFreshdeskJson<RawTicket[]>(
              `/tickets?requester_id=${contactId}`,
              apiKey
            );
            return Array.isArray(byRequester) ? byRequester : [];
          } catch (fallbackErr) {
            const fallbackMsg = fallbackErr instanceof Error ? fallbackErr.message : '';
            if (fallbackMsg.includes('HTTP 404')) return [];
            throw fallbackErr;
          }
        }
        return [];
      };

      const [tickets, emailConfigs] = await Promise.all([
        fetchTicketsForEmail(),
        this.config.supportEmail ? Promise.resolve([]) : this.getFreshdeskEmailConfigs(apiKey),
      ]);

      const scopedTickets = (Array.isArray(tickets) ? tickets : [])
        .filter((t) => {
          const gid = t.group_id !== null && t.group_id !== undefined ? Number(t.group_id) : null;
          if (gid !== null && disallowedOtherBrandGroups.has(gid)) return false;
          if (gid !== null && !allowedGroups.has(gid)) return false;
          if (t.subject && /\b(diesel|reebok)\b/i.test(t.subject)) return false;
          return true;
        })
        .sort((a, b) =>
          (b.updated_at || b.created_at || '').localeCompare(a.updated_at || a.created_at || '')
        );

      const bareOrder = params.orderNumber.trim().toUpperCase().replace(/^#/, '');
      const upperShps = params.shipmentReferences.map((s) => s.trim().toUpperCase());

      const orderMatchedTicket = scopedTickets.find((t) => {
        const subj = (t.subject || '').toUpperCase();
        if (bareOrder && subj.includes(bareOrder)) return true;
        return upperShps.some((shp) => shp && subj.includes(shp));
      });

      const selectedTicket = orderMatchedTicket || scopedTickets[0] || null;
      const ticketNumber = selectedTicket ? `#${selectedTicket.id}` : null;
      const resolvedSupportEmail =
        this.config.supportEmail ||
        this.pickJeepSafeSupportEmail(emailConfigs, selectedTicket?.email_config_id) ||
        resolvedFallbackEmail;

      return {
        status: ticketNumber ? 'ticket_found' : 'no_ticket',
        ticketNumber,
        supportEmail: resolvedSupportEmail,
        mailtoHref: buildMailto(resolvedSupportEmail, ticketNumber),
      };
    } catch {
      return {
        status: 'unavailable',
        ticketNumber: null,
        supportEmail: resolvedFallbackEmail,
        mailtoHref: buildMailto(resolvedFallbackEmail, null),
      };
    }
  }

  public async verifyOrderOwnershipViaFreshdesk(params: {
    orderNumber: string;
    email: string;
  }): Promise<boolean> {
    const apiKey = await this.secretManager.getFreshdeskApiKey();
    const bareOrder = params.orderNumber.trim().toUpperCase().replace(/^#/, '');
    const normalizedEmail = params.email.trim().toLowerCase();
    if (!apiKey || !bareOrder || !normalizedEmail || !normalizedEmail.includes('@')) {
      return false;
    }

    const allowedGroups = new Set<number>([
      this.config.freshdeskJeepGroupId,
      this.config.freshdeskCsGroupId,
    ]);
    const disallowedOtherBrandGroups = new Set<number>([24000009010, 24000009035]);
    const escapedOrder = bareOrder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const orderRegex = new RegExp(`(?<![A-Z0-9])#?${escapedOrder}(?![A-Z0-9])`, 'i');

    type RawTicket = {
      id: number;
      group_id?: number | null;
      subject?: string;
      description_text?: string;
      description?: string;
      custom_fields?: Record<string, unknown>;
    };

    try {
      let tickets: RawTicket[] = [];
      try {
        const direct = await this.fetchFreshdeskJson<RawTicket[]>(
          `/tickets?email=${encodeURIComponent(normalizedEmail)}`,
          apiKey
        );
        if (Array.isArray(direct)) tickets = direct;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (!msg.includes('HTTP 404')) {
          const contacts = await this.fetchFreshdeskJson<Array<{ id: number }>>(
            `/contacts?email=${encodeURIComponent(normalizedEmail)}`,
            apiKey
          );
          const contactId = Array.isArray(contacts) ? contacts[0]?.id : undefined;
          if (contactId) {
            const byRequester = await this.fetchFreshdeskJson<RawTicket[]>(
              `/tickets?requester_id=${contactId}`,
              apiKey
            );
            if (Array.isArray(byRequester)) tickets = byRequester;
          }
        }
      }

      const scopedTickets = tickets.filter((t) => {
        const gid = t.group_id !== null && t.group_id !== undefined ? Number(t.group_id) : null;
        if (gid !== null && disallowedOtherBrandGroups.has(gid)) return false;
        if (gid !== null && !allowedGroups.has(gid)) return false;
        if (t.subject && /\b(diesel|reebok)\b/i.test(t.subject)) return false;
        return true;
      });

      for (const ticket of scopedTickets) {
        const cfText = ticket.custom_fields
          ? Object.values(ticket.custom_fields)
              .filter((v) => v !== null && v !== undefined)
              .join(' ')
          : '';
        const baseText = `${ticket.subject || ''} ${ticket.description_text || ticket.description || ''} ${cfText}`;
        if (orderRegex.test(baseText)) {
          return true;
        }
        try {
          const convos = await this.fetchFreshdeskJson<
            Array<{ private?: boolean; body_text?: string; body?: string }>
          >(`/tickets/${ticket.id}/conversations`, apiKey);
          const publicText = (Array.isArray(convos) ? convos : [])
            .filter((c) => c.private !== true)
            .map((c) => c.body_text || c.body || '')
            .join(' ');
          if (orderRegex.test(publicText)) {
            return true;
          }
        } catch {
          // Continue checking remaining tickets
        }
      }
      return false;
    } catch {
      return false;
    }
  }
}
