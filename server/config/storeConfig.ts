export interface StoreIntegrationConfig {
  brandName: 'Jeep Apparel';
  storeKey: 'jeep';
  /** Public retail domain for display and customer links. */
  storefrontDomain: string;
  /** Store identifier header used by ReturnGO (x-shop-name). */
  returnGoShopName: string | null;
  requestedMode: 'mock' | 'live';
  returnGoRequestedMode: 'mock' | 'live';
  parcelNinjaRequestedMode: 'mock' | 'live';
  gcpProjectId: string;
  gcpProjectNumber: string;
  orderSessionTtlMs: number;
  sectionCacheTtlMs: number;
  returnGoBaseUrl: string;
  parcelNinjaBaseUrl: string;
  shopifyMcpUrl: string;
  /** Server-side candidate verifier MCP endpoint (Phase 1 Preview fallback only). Never exposed to browser. */
  shopifyMcpVerifyUrl: string;
  /** Server-side staged contact-candidate MCP endpoint (post-verification missing contact lookup only). Never exposed to browser. */
  shopifyMcpContactUrl: string | null;
  /** Server-side feature flag for Shopify verification fallback; defaults strictly to false. */
  enableShopifyVerificationFallback: boolean;
  /** Private server-side store UUID for Jeep Apparel ONLY; never exposed to browser. */
  parcelNinjaStoreId: string | null;
  /** Read-only Freshdesk support lookup scoped strictly to eComplete Customer Service Team (24000009265) and Jeep Apparel (24000009038). */
  freshdeskDomain: string;
  freshdeskCsGroupId: number;
  freshdeskJeepGroupId: number;
  supportEmail: string | null;
  /** Restricted Google Sheet warehouse notices config (read-only). */
  warehouseSheetId: string;
  warehouseSheetGid: number;
  warehouseAllowedSenders: string[];
  portalServiceAccountEmail: string;
  /** Approved HTTPS carrier tracking hostnames. Never emit unverified tracking URLs. */
  allowedTrackingHosts: string[];
}

function parseHostList(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(',')
    .map((entry) => {
      const trimmed = entry.trim().toLowerCase();
      if (!trimmed) return '';
      try {
        const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
        return parsed.hostname.toLowerCase();
      } catch {
        return trimmed.replace(/^https?:\/\//, '').split('/')[0].toLowerCase();
      }
    })
    .filter(Boolean);
}

export function loadStoreConfig(): StoreIntegrationConfig {
  const storefrontDomain = (process.env.STOREFRONT_DOMAIN || 'www.jeepapparel.co.za').trim();

  const parcelNinjaStoreId = (
    process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID ||
    process.env.PNJ_STORE_ID ||
    ''
  ).trim() || null;
  const parcelNinjaUser = (
    process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME ||
    process.env.PNJ_USER ||
    ''
  ).trim();
  const parcelNinjaPass = (
    process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD ||
    process.env.PNJ_PASSWORD ||
    ''
  ).trim();
  const parcelNinjaCredsReady = Boolean(parcelNinjaStoreId && parcelNinjaUser && parcelNinjaPass);

  const returnGoShopName = process.env.RETURNGO_SHOP_NAME?.trim() || null;
  const returnGoCredsReady = Boolean(
    process.env.RETURNGO_API_KEY?.trim() && returnGoShopName
  );

  const parsedFreshdeskGroup = Number(process.env.FRESHDESK_CS_GROUP_ID || '24000009265');
  const parsedFreshdeskJeepGroup = Number(process.env.FRESHDESK_JEEP_GROUP_ID || '24000009038');

  return {
    brandName: 'Jeep Apparel',
    storeKey: 'jeep',
    storefrontDomain,
    returnGoShopName,
    requestedMode: parcelNinjaCredsReady ? 'live' : 'mock',
    returnGoRequestedMode: returnGoCredsReady ? 'live' : 'mock',
    parcelNinjaRequestedMode: parcelNinjaCredsReady ? 'live' : 'mock',
    gcpProjectId: (process.env.GCP_PROJECT_ID || 'weighty-arch-484310-b1').trim(),
    gcpProjectNumber: (process.env.GCP_PROJECT_NUMBER || '213185505458').trim(),
    orderSessionTtlMs: 15 * 60 * 1000,
    sectionCacheTtlMs: 60 * 1000,
    returnGoBaseUrl: (process.env.RETURNGO_BASE_URL || 'https://api.returngo.ai').trim(),
    parcelNinjaBaseUrl: (
      process.env.PARCELNINJA_BASE_URL || 'https://storeapi.parcelninja.com/api/v1'
    ).trim(),
    shopifyMcpUrl: 'https://shopify-jeepnew-readonly-med4zejlza-bq.a.run.app/mcp',
    shopifyMcpVerifyUrl:
      'https://verify-candidate---shopify-jeepnew-readonly-med4zejlza-bq.a.run.app/mcp',
    shopifyMcpContactUrl:
      process.env.JEEP_SHOPIFY_MCP_CONTACT_URL?.trim() || null,
    enableShopifyVerificationFallback:
      process.env.ENABLE_SHOPIFY_VERIFICATION_FALLBACK?.trim().toLowerCase() === 'true',
    parcelNinjaStoreId,
    freshdeskDomain: (process.env.FRESHDESK_DOMAIN || 'ecomplete.freshdesk.com').trim(),
    freshdeskCsGroupId: Number.isFinite(parsedFreshdeskGroup)
      ? parsedFreshdeskGroup
      : 24000009265,
    freshdeskJeepGroupId: Number.isFinite(parsedFreshdeskJeepGroup)
      ? parsedFreshdeskJeepGroup
      : 24000009038,
    supportEmail: process.env.JEEP_SUPPORT_EMAIL?.trim() || null,
    warehouseSheetId: '1DsLBFap5sPZ3hZaRiViJRdSBj4DlxNf4Bnky_rIIwvQ',
    warehouseSheetGid: 0,
    warehouseAllowedSenders: ['support.sm@dpwssa.com', 'customerservice@ecomplete.co.za'],
    portalServiceAccountEmail:
      'jeep-triage-portal@weighty-arch-484310-b1.iam.gserviceaccount.com',
    allowedTrackingHosts: parseHostList(process.env.TRACKING_HOSTS),
  };
}
