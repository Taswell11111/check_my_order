import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {
  CustomerShopifyOrderSectionDTO,
  CustomerShopifyProductDTO,
} from '../../src/types/portal.ts';
import type { StoreIntegrationConfig } from '../config/storeConfig.ts';
import type { SecretManagerService } from './secretManager.ts';

export type ShopifyVerificationOutcome =
  | {
      matched: true;
    }
  | {
      matched: false;
      reason: 'NOT_MATCHED' | 'VERIFICATION_ABSENT' | 'UPSTREAM_UNAVAILABLE';
    };

export interface ShopifyOrderContactResult {
  ok: boolean;
  customerName: string | null;
  contactNumber: string | null;
}

export interface ShopifyMcpOrderProvider {
  getOrderForVerifiedOrder(orderNumber: string): Promise<CustomerShopifyOrderSectionDTO>;
  getOrderContactForVerifiedOrder?(
    orderNumber: string
  ): Promise<ShopifyOrderContactResult>;
  verifyOrderCheckoutEmail?(
    orderNumber: string,
    checkoutEmail: string
  ): Promise<ShopifyVerificationOutcome>;
  verifyOrderEmailViaCandidate?(
    orderNumber: string,
    checkoutEmail: string
  ): Promise<ShopifyVerificationOutcome>;
  probeConnectivity?(probeOrderName?: string): Promise<Record<string, unknown>>;
}

export function parseCandidateVerifyResult(result: {
  isError?: boolean;
  content?: unknown;
}): ShopifyVerificationOutcome {
  if (result.isError) {
    return { matched: false, reason: 'UPSTREAM_UNAVAILABLE' };
  }

  const contentList = Array.isArray(result.content) ? result.content : [];
  const textPart = contentList.find(
    (item: unknown): item is { type: 'text'; text: string } =>
      Boolean(
        item &&
          typeof item === 'object' &&
          (item as { type?: unknown }).type === 'text' &&
          typeof (item as { text?: unknown }).text === 'string'
      )
  );

  if (!textPart) {
    return { matched: false, reason: 'UPSTREAM_UNAVAILABLE' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(textPart.text);
  } catch {
    return { matched: false, reason: 'UPSTREAM_UNAVAILABLE' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { matched: false, reason: 'UPSTREAM_UNAVAILABLE' };
  }

  const obj = parsed as Record<string, unknown>;
  if ('error' in obj && obj.error !== undefined && obj.error !== null) {
    return { matched: false, reason: 'UPSTREAM_UNAVAILABLE' };
  }

  if (obj.matched === true) {
    return { matched: true };
  }
  if (obj.matched === false) {
    return { matched: false, reason: 'NOT_MATCHED' };
  }

  return { matched: false, reason: 'UPSTREAM_UNAVAILABLE' };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

interface RawShopifyImage {
  url?: string | null;
  altText?: string | null;
}

interface RawShopifyLineItemNode {
  title?: string | null;
  variantTitle?: string | null;
  sku?: string | null;
  quantity?: number | null;
  image?: RawShopifyImage | null;
}

interface RawShopifyMailingAddress {
  name?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  phone?: string | null;
}

interface RawShopifyOrderPayload {
  order?: {
    id?: string;
    name?: string;
    createdAt?: string | null;
    phone?: string | null;
    customerName?: string | null;
    contactNumber?: string | null;
    shippingAddress?: RawShopifyMailingAddress | null;
    billingAddress?: RawShopifyMailingAddress | null;
    lineItems?: {
      nodes?: RawShopifyLineItemNode[] | null;
      pageInfo?: {
        hasNextPage?: boolean;
      } | null;
    } | null;
  } | null;
}

function cleanOrderContactField(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('@')) return null;
  if (/^(unavailable|n\/a|none|null|undefined|-+)$/i.test(trimmed)) return null;
  return trimmed;
}

function extractOrderAddressName(addr: RawShopifyMailingAddress | null | undefined): string | null {
  if (!addr || typeof addr !== 'object') return null;
  const direct = cleanOrderContactField(addr.name);
  if (direct) return direct;
  const first = cleanOrderContactField(addr.firstName);
  const last = cleanOrderContactField(addr.lastName);
  const combined = [first, last].filter(Boolean).join(' ').trim();
  return combined || null;
}

export function normalizeShopifyOrderName(orderNumber: string): string {
  return orderNumber.trim().replace(/^#+/, '').toUpperCase();
}

export function safeShopifyImageUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function parseShopifyOrderToolPayload(
  rawText: string,
  fallbackOrderName: string
): CustomerShopifyOrderSectionDTO {
  let parsed: RawShopifyOrderPayload;
  try {
    parsed = JSON.parse(rawText) as RawShopifyOrderPayload;
  } catch {
    return {
      meta: {
        sourceName: 'Shopify',
        status: 'unavailable',
        lastUpdatedAt: null,
        servedFromCache: false,
        statusMessage: 'Product details could not be parsed right now.',
        demoMode: false,
      },
      data: null,
    };
  }

  const order = parsed?.order;
  if (!order) {
    return {
      meta: {
        sourceName: 'Shopify',
        status: 'empty',
        lastUpdatedAt: new Date().toISOString(),
        servedFromCache: false,
        statusMessage: 'Product details are unavailable for this order.',
        demoMode: false,
      },
      data: null,
    };
  }

  const rawNodes = Array.isArray(order.lineItems?.nodes) ? order.lineItems.nodes : [];
  const products: CustomerShopifyProductDTO[] = rawNodes
    .filter((node): node is RawShopifyLineItemNode => Boolean(node && typeof node === 'object'))
    .map((node) => {
      const title = typeof node.title === 'string' && node.title.trim() ? node.title.trim() : 'Order item';
      const variantTitle =
        typeof node.variantTitle === 'string' && node.variantTitle.trim()
          ? node.variantTitle.trim()
          : null;
      const sku = typeof node.sku === 'string' && node.sku.trim() ? node.sku.trim() : null;
      const quantity =
        typeof node.quantity === 'number' && Number.isFinite(node.quantity) && node.quantity > 0
          ? node.quantity
          : 1;
      const imageUrl = safeShopifyImageUrl(node.image?.url);
      const imageAltText =
        typeof node.image?.altText === 'string' && node.image.altText.trim()
          ? node.image.altText.trim()
          : null;
      return {
        title,
        variantTitle,
        sku,
        quantity,
        imageUrl,
        imageAltText,
      };
    });

  const createdAt =
    typeof order.createdAt === 'string' && order.createdAt.trim() ? order.createdAt.trim() : null;
  const normalizedFallback = normalizeShopifyOrderName(fallbackOrderName);
  const orderName =
    typeof order.name === 'string' && order.name.trim()
      ? normalizeShopifyOrderName(order.name)
      : normalizedFallback;

  // Never substitute contact details or items from a different order
  if (normalizedFallback && orderName && orderName !== normalizedFallback) {
    return {
      meta: {
        sourceName: 'Shopify',
        status: 'empty',
        lastUpdatedAt: new Date().toISOString(),
        servedFromCache: false,
        statusMessage: 'Product details are unavailable for this order.',
        demoMode: false,
      },
      data: null,
    };
  }

  const customerName =
    extractOrderAddressName(order.shippingAddress) ||
    extractOrderAddressName(order.billingAddress) ||
    cleanOrderContactField(order.customerName);
  const contactNumber =
    cleanOrderContactField(order.shippingAddress?.phone) ||
    cleanOrderContactField(order.billingAddress?.phone) ||
    cleanOrderContactField(order.phone) ||
    cleanOrderContactField(order.contactNumber);

  return {
    meta: {
      sourceName: 'Shopify',
      status: products.length > 0 || createdAt ? 'available' : 'empty',
      lastUpdatedAt: new Date().toISOString(),
      servedFromCache: false,
      statusMessage:
        products.length === 0 ? 'Product details are unavailable for this order.' : null,
      demoMode: false,
    },
    data: {
      orderName,
      createdAt,
      customerName,
      contactNumber,
      products,
      hasNextPage: Boolean(order.lineItems?.pageInfo?.hasNextPage),
    },
  };
}

function asContactRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickCleanString(obj: Record<string, unknown> | null, keys: string[]): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string') {
      const cleaned = cleanOrderContactField(val);
      if (cleaned) return cleaned;
    }
  }
  return null;
}

function extractSnakeOrCamelAddressName(addr: Record<string, unknown> | null): string | null {
  if (!addr) return null;
  const direct = pickCleanString(addr, ['name', 'full_name', 'fullName', 'customer_name', 'customerName']);
  if (direct) return direct;
  const first = pickCleanString(addr, ['first_name', 'firstName']);
  const last = pickCleanString(addr, ['last_name', 'lastName']);
  const combined = [first, last].filter(Boolean).join(' ').trim();
  return combined || null;
}

export function parseShopifyOrderContactPayload(
  rawText: string,
  expectedOrderName: string
): ShopifyOrderContactResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, customerName: null, contactNumber: null };
  }

  let root = asContactRecord(parsed);
  if (!root) {
    return { ok: false, customerName: null, contactNumber: null };
  }
  if ('error' in root && root.error !== undefined && root.error !== null) {
    return { ok: false, customerName: null, contactNumber: null };
  }

  // Handle data / result wrappers if present
  if (
    !root.order_name &&
    !root.customer_name &&
    !root.customerName &&
    !root.contact_number &&
    !root.contactNumber &&
    !root.order
  ) {
    const unwrapped = asContactRecord(root.data) || asContactRecord(root.result);
    if (unwrapped) {
      root = unwrapped;
    }
  }

  const orderObj = asContactRecord(root.order);
  const contactObj = asContactRecord(root.contact);
  const customerObj =
    asContactRecord(root.customer) ||
    asContactRecord(orderObj?.customer) ||
    asContactRecord(contactObj?.customer);
  const normalizedExpected = normalizeShopifyOrderName(expectedOrderName);

  const returnedOrderRaw =
    (typeof root.order_name === 'string' && root.order_name) ||
    (typeof root.orderName === 'string' && root.orderName) ||
    (typeof orderObj?.name === 'string' && orderObj.name) ||
    (typeof orderObj?.order_name === 'string' && orderObj.order_name) ||
    '';

  if (normalizedExpected && returnedOrderRaw.trim()) {
    const normalizedReturned = normalizeShopifyOrderName(returnedOrderRaw);
    if (normalizedReturned && normalizedReturned !== normalizedExpected) {
      return { ok: false, customerName: null, contactNumber: null };
    }
  }

  const shippingAddr =
    asContactRecord(root.shipping_address) ||
    asContactRecord(root.shippingAddress) ||
    asContactRecord(orderObj?.shipping_address) ||
    asContactRecord(orderObj?.shippingAddress);
  const billingAddr =
    asContactRecord(root.billing_address) ||
    asContactRecord(root.billingAddress) ||
    asContactRecord(orderObj?.billing_address) ||
    asContactRecord(orderObj?.billingAddress);

  const customerName =
    pickCleanString(root, ['customer_name', 'customerName', 'contact_name', 'contactName', 'name']) ||
    extractSnakeOrCamelAddressName(contactObj) ||
    extractSnakeOrCamelAddressName(customerObj) ||
    extractSnakeOrCamelAddressName(shippingAddr) ||
    extractSnakeOrCamelAddressName(billingAddr) ||
    pickCleanString(orderObj, ['customer_name', 'customerName']);

  const contactNumber =
    pickCleanString(root, [
      'contact_number',
      'contactNumber',
      'phone_number',
      'phoneNumber',
      'phone',
    ]) ||
    pickCleanString(contactObj, ['contact_number', 'contactNumber', 'phone_number', 'phoneNumber', 'phone']) ||
    pickCleanString(customerObj, ['contact_number', 'contactNumber', 'phone_number', 'phoneNumber', 'phone']) ||
    pickCleanString(shippingAddr, ['phone', 'phone_number', 'phoneNumber', 'contact_number']) ||
    pickCleanString(billingAddr, ['phone', 'phone_number', 'phoneNumber', 'contact_number']) ||
    pickCleanString(orderObj, ['phone', 'contact_number', 'contactNumber', 'phone_number', 'phoneNumber']);

  return {
    ok: true,
    customerName,
    contactNumber,
  };
}

export class LiveShopifyMcpProvider implements ShopifyMcpOrderProvider {
  private readonly config: StoreIntegrationConfig;
  private readonly secretManager: SecretManagerService;

  constructor(config: StoreIntegrationConfig, secretManager: SecretManagerService) {
    this.config = config;
    this.secretManager = secretManager;
  }

  public async getOrderForVerifiedOrder(
    orderNumber: string
  ): Promise<CustomerShopifyOrderSectionDTO> {
    const normalizedOrderName = normalizeShopifyOrderName(orderNumber);
    if (!normalizedOrderName) {
      return {
        meta: {
          sourceName: 'Shopify',
          status: 'empty',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: 'Product details are unavailable for this order.',
          demoMode: false,
        },
        data: null,
      };
    }

    const mcpKey = await this.secretManager.getShopifyMcpKey();
    if (!mcpKey) {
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

    const transport = new StreamableHTTPClientTransport(new URL(this.config.shopifyMcpUrl), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${mcpKey}`,
        },
      },
    });
    const client = new Client({
      name: 'jeep-apparel-customer-portal',
      version: '1.0.0',
    });

    try {
      await Promise.race([
        client.connect(transport),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('MCP connection timeout')), 8_000)
        ),
      ]);

      const result = await Promise.race([
        client.callTool({
          name: 'get_order_by_name',
          arguments: { order_name: normalizedOrderName },
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('MCP call timeout')), 8_000)
        ),
      ]);

      if (result.isError) {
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

      const contentList = Array.isArray(result.content) ? result.content : [];
      const textPart = contentList.find(
        (item: { type: string; text?: string }): item is { type: 'text'; text: string } =>
          Boolean(item && typeof item === 'object' && item.type === 'text' && 'text' in item)
      );

      if (!textPart || typeof textPart.text !== 'string') {
        if (result.structuredContent && typeof result.structuredContent === 'object') {
          return parseShopifyOrderToolPayload(
            JSON.stringify(result.structuredContent),
            normalizedOrderName
          );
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

      return parseShopifyOrderToolPayload(textPart.text, normalizedOrderName);
    } catch {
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
    } finally {
      try {
        await transport.close();
      } catch {
        // Ignore transport close errors
      }
    }
  }

  /**
   * Restricted server-side verification capability: verifies BOTH exact normalized
   * order number AND the checkout email captured directly on the Shopify order
   * (never current customer profile email alone). Returns only verified/no-match/unavailable.
   */
  public async verifyOrderCheckoutEmail(
    rawOrderNumber: string,
    rawCheckoutEmail: string
  ): Promise<ShopifyVerificationOutcome> {
    const normalizedOrderName = normalizeShopifyOrderName(rawOrderNumber);
    const targetEmail = rawCheckoutEmail.trim().toLowerCase();
    if (!normalizedOrderName || !targetEmail || !targetEmail.includes('@')) {
      return { matched: false, reason: 'NOT_MATCHED' };
    }

    const mcpKey = await this.secretManager.getShopifyMcpKey();
    if (!mcpKey) {
      return { matched: false, reason: 'UPSTREAM_UNAVAILABLE' };
    }

    const transport = new StreamableHTTPClientTransport(new URL(this.config.shopifyMcpUrl), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${mcpKey}`,
        },
      },
    });
    const client = new Client({
      name: 'jeep-apparel-customer-portal',
      version: '1.0.0',
    });

    try {
      await Promise.race([
        client.connect(transport),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('MCP connection timeout')), 8_000)
        ),
      ]);

      const result = await Promise.race([
        client.callTool({
          name: 'get_order_by_name',
          arguments: { order_name: normalizedOrderName },
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('MCP call timeout')), 8_000)
        ),
      ]);

      if (result.isError) {
        return { matched: false, reason: 'UPSTREAM_UNAVAILABLE' };
      }

      let rawPayloadText: string | null = null;
      const contentList = Array.isArray(result.content) ? result.content : [];
      const textPart = contentList.find(
        (item: { type: string; text?: string }): item is { type: 'text'; text: string } =>
          Boolean(item && typeof item === 'object' && item.type === 'text' && 'text' in item)
      );
      if (textPart && typeof textPart.text === 'string') {
        rawPayloadText = textPart.text;
      } else if (result.structuredContent && typeof result.structuredContent === 'object') {
        rawPayloadText = JSON.stringify(result.structuredContent);
      }

      if (!rawPayloadText) {
        return { matched: false, reason: 'UPSTREAM_UNAVAILABLE' };
      }

      let parsedObj: Record<string, unknown>;
      try {
        parsedObj = JSON.parse(rawPayloadText) as Record<string, unknown>;
      } catch {
        return { matched: false, reason: 'UPSTREAM_UNAVAILABLE' };
      }

      const order =
        parsedObj.order && typeof parsedObj.order === 'object'
          ? (parsedObj.order as Record<string, unknown>)
          : null;
      if (!order) {
        return { matched: false, reason: 'NOT_MATCHED' };
      }

      const shopifyOrderName =
        typeof order.name === 'string' ? normalizeShopifyOrderName(order.name) : '';
      if (!shopifyOrderName || shopifyOrderName !== normalizedOrderName) {
        return { matched: false, reason: 'NOT_MATCHED' };
      }

      // Require the email captured on the Shopify order at checkout (order.email),
      // never falling back to current customer profile email (order.customer.email).
      const orderEmail =
        typeof order.email === 'string' ? order.email.trim().toLowerCase() : '';
      if (!orderEmail || !orderEmail.includes('@')) {
        return { matched: false, reason: 'VERIFICATION_ABSENT' };
      }

      if (orderEmail !== targetEmail) {
        return { matched: false, reason: 'NOT_MATCHED' };
      }

      return { matched: true };
    } catch {
      return { matched: false, reason: 'UPSTREAM_UNAVAILABLE' };
    } finally {
      try {
        await transport.close();
      } catch {
        // Ignore transport close errors
      }
    }
  }

  /**
   * Phase 1 Preview verification fallback: calls candidate MCP tool `verify_order_email`
   * at `shopifyMcpVerifyUrl` with separate bearer credential `JEEP_SHOPIFY_MCP_VERIFY_KEY`.
   * Fails closed on any HTTP, JSON-RPC, timeout, tool error, or unexpected payload.
   */
  public async verifyOrderEmailViaCandidate(
    rawOrderNumber: string,
    rawCheckoutEmail: string
  ): Promise<ShopifyVerificationOutcome> {
    const normalizedOrderName = normalizeShopifyOrderName(rawOrderNumber);
    const trimmedEmail = rawCheckoutEmail.trim();
    if (!normalizedOrderName || !trimmedEmail || !trimmedEmail.includes('@')) {
      return { matched: false, reason: 'NOT_MATCHED' };
    }

    const verifyKey = await this.secretManager.getShopifyMcpVerifyKey();
    if (!verifyKey) {
      return { matched: false, reason: 'UPSTREAM_UNAVAILABLE' };
    }

    const transport = new StreamableHTTPClientTransport(new URL(this.config.shopifyMcpVerifyUrl), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${verifyKey}`,
        },
      },
    });
    const client = new Client({
      name: 'jeep-apparel-customer-portal-verifier',
      version: '1.0.0',
    });

    try {
      await withTimeout(client.connect(transport), 8_000, 'MCP verify connection timeout');
      const result = await withTimeout(
        client.callTool({
          name: 'verify_order_email',
          arguments: {
            order_name: normalizedOrderName,
            email: trimmedEmail,
          },
        }),
        8_000,
        'MCP verify call timeout'
      );

      return parseCandidateVerifyResult({
        isError: Boolean(result.isError),
        content: result.content,
      });
    } catch {
      return { matched: false, reason: 'UPSTREAM_UNAVAILABLE' };
    } finally {
      try {
        await transport.close();
      } catch {
        // Ignore transport close errors
      }
    }
  }

  private async createContactMcpClient(): Promise<
    | {
        ok: true;
        client: Client;
        transport: StreamableHTTPClientTransport;
        usesVerifyUrl: boolean;
        usesVerifyKey: boolean;
      }
    | { ok: false; configured: boolean; reason: string }
  > {
    const rawContactUrl = this.config.shopifyMcpContactUrl?.trim() || '';
    if (!rawContactUrl) {
      return { ok: false, configured: false, reason: 'missing_contact_url' };
    }

    const contactKey = await this.secretManager.getShopifyMcpContactKey();
    if (!contactKey) {
      return { ok: false, configured: false, reason: 'missing_contact_key' };
    }

    let endpointUrl: URL;
    try {
      endpointUrl = new URL(rawContactUrl);
      const isLoopback =
        endpointUrl.hostname === '127.0.0.1' || endpointUrl.hostname === 'localhost';
      if (endpointUrl.protocol !== 'https:' && !(isLoopback && endpointUrl.protocol === 'http:')) {
        return { ok: false, configured: true, reason: 'invalid_url_protocol' };
      }
    } catch {
      return { ok: false, configured: true, reason: 'invalid_url' };
    }

    const verifyKey = await this.secretManager.getShopifyMcpVerifyKey();
    const transport = new StreamableHTTPClientTransport(endpointUrl, {
      requestInit: {
        headers: {
          Authorization: `Bearer ${contactKey}`,
        },
      },
    });
    const client = new Client({
      name: 'jeep-apparel-customer-portal-contact',
      version: '1.0.0',
    });

    return {
      ok: true,
      client,
      transport,
      usesVerifyUrl: rawContactUrl === this.config.shopifyMcpVerifyUrl,
      usesVerifyKey: Boolean(verifyKey && contactKey === verifyKey),
    };
  }

  /**
   * Post-verification, session-scoped contact lookup on the staged contact-candidate
   * MCP endpoint using dedicated JEEP_SHOPIFY_MCP_CONTACT_KEY.
   * Never falls back to the verifier URL/key/client and never logs contact values, credentials, or raw payloads.
   */
  public async getOrderContactForVerifiedOrder(
    rawOrderNumber: string
  ): Promise<ShopifyOrderContactResult> {
    const normalizedOrderName = normalizeShopifyOrderName(rawOrderNumber);
    if (!normalizedOrderName) {
      return { ok: false, customerName: null, contactNumber: null };
    }

    const conn = await this.createContactMcpClient();
    if (!conn.ok) {
      return { ok: false, customerName: null, contactNumber: null };
    }

    const { client, transport } = conn;
    try {
      await withTimeout(client.connect(transport), 8_000, 'MCP contact connection timeout');
      const result = await withTimeout(
        client.callTool({
          name: 'get_order_contact',
          arguments: {
            order_name: normalizedOrderName,
            presence_only: false,
          },
        }),
        8_000,
        'MCP contact call timeout'
      );

      if (result.isError) {
        return { ok: false, customerName: null, contactNumber: null };
      }

      const contentList = Array.isArray(result.content) ? result.content : [];
      const textPart = contentList.find(
        (item: { type: string; text?: string }): item is { type: 'text'; text: string } =>
          Boolean(item && typeof item === 'object' && item.type === 'text' && 'text' in item)
      );

      if (textPart && typeof textPart.text === 'string') {
        return parseShopifyOrderContactPayload(textPart.text, normalizedOrderName);
      }

      if (result.structuredContent && typeof result.structuredContent === 'object') {
        return parseShopifyOrderContactPayload(
          JSON.stringify(result.structuredContent),
          normalizedOrderName
        );
      }

      return { ok: false, customerName: null, contactNumber: null };
    } catch {
      return { ok: false, customerName: null, contactNumber: null };
    } finally {
      try {
        await transport.close();
      } catch {
        // Ignore transport close errors
      }
    }
  }

  /**
   * Restricted non-PII connectivity & schema probe for /api/readiness?probe=1.
   * Never returns email values, customer names, or raw PII.
   */
  public async probeConnectivity(probeOrderName = 'J23623'): Promise<Record<string, unknown>> {
    const mcpKey = await this.secretManager.getShopifyMcpKey();
    if (!mcpKey) {
      return { ok: false, reason: 'missing_credentials' };
    }

    const normalizedOrderName = normalizeShopifyOrderName(probeOrderName) || 'J23623';
    const transport = new StreamableHTTPClientTransport(new URL(this.config.shopifyMcpUrl), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${mcpKey}`,
        },
      },
    });
    const client = new Client({
      name: 'jeep-apparel-customer-portal-probe',
      version: '1.0.0',
    });

    try {
      await Promise.race([
        client.connect(transport),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('MCP connection timeout')), 8_000)
        ),
      ]);

      const toolsList = await Promise.race([
        client.listTools(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('MCP listTools timeout')), 8_000)
        ),
      ]);

      const availableTools = (toolsList.tools || []).map((t) => ({
        name: t.name,
        inputKeys:
          t.inputSchema &&
          typeof t.inputSchema === 'object' &&
          'properties' in t.inputSchema &&
          t.inputSchema.properties &&
          typeof t.inputSchema.properties === 'object'
            ? Object.keys(t.inputSchema.properties as Record<string, unknown>)
            : [],
      }));

      const result = await Promise.race([
        client.callTool({
          name: 'get_order_by_name',
          arguments: { order_name: normalizedOrderName },
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('MCP call timeout')), 8_000)
        ),
      ]);

      if (result.isError) {
        return {
          ok: false,
          reason: 'mcp_tool_error',
          availableTools,
        };
      }

      let rawPayloadText: string | null = null;
      const contentList = Array.isArray(result.content) ? result.content : [];
      const textPart = contentList.find(
        (item: { type: string; text?: string }): item is { type: 'text'; text: string } =>
          Boolean(item && typeof item === 'object' && item.type === 'text' && 'text' in item)
      );
      if (textPart && typeof textPart.text === 'string') {
        rawPayloadText = textPart.text;
      } else if (result.structuredContent && typeof result.structuredContent === 'object') {
        rawPayloadText = JSON.stringify(result.structuredContent);
      }

      if (!rawPayloadText) {
        return {
          ok: false,
          reason: 'empty_tool_payload',
          availableTools,
        };
      }

      const parsedObj = JSON.parse(rawPayloadText) as Record<string, unknown>;
      const orderObj =
        parsedObj.order && typeof parsedObj.order === 'object'
          ? (parsedObj.order as Record<string, unknown>)
          : null;
      const customerObj =
        orderObj?.customer && typeof orderObj.customer === 'object'
          ? (orderObj.customer as Record<string, unknown>)
          : null;
      const lineItemsObj =
        orderObj?.lineItems && typeof orderObj.lineItems === 'object'
          ? (orderObj.lineItems as Record<string, unknown>)
          : null;
      const nodes = Array.isArray(lineItemsObj?.nodes) ? lineItemsObj.nodes : [];
      const firstNode =
        nodes[0] && typeof nodes[0] === 'object'
          ? (nodes[0] as Record<string, unknown>)
          : null;

      const shippingObj =
        orderObj?.shippingAddress && typeof orderObj.shippingAddress === 'object'
          ? (orderObj.shippingAddress as RawShopifyMailingAddress)
          : null;
      const billingObj =
        orderObj?.billingAddress && typeof orderObj.billingAddress === 'object'
          ? (orderObj.billingAddress as RawShopifyMailingAddress)
          : null;
      const hasOrderContactNameField = Boolean(
        extractOrderAddressName(shippingObj) ||
          extractOrderAddressName(billingObj) ||
          cleanOrderContactField(
            typeof orderObj?.customerName === 'string' ? orderObj.customerName : null
          )
      );
      const hasOrderContactPhoneField = Boolean(
        cleanOrderContactField(shippingObj?.phone) ||
          cleanOrderContactField(billingObj?.phone) ||
          cleanOrderContactField(typeof orderObj?.phone === 'string' ? orderObj.phone : null) ||
          cleanOrderContactField(
            typeof orderObj?.contactNumber === 'string' ? orderObj.contactNumber : null
          )
      );

      const contactCandidate = await this.probeContactConnectivity(normalizedOrderName);

      return {
        ok: true,
        probeOrderName: normalizedOrderName,
        availableTools,
        topLevelPayloadKeys: Object.keys(parsedObj),
        orderFound: Boolean(orderObj),
        orderKeys: orderObj ? Object.keys(orderObj) : [],
        hasOrderCheckoutEmailField: Boolean(
          orderObj && typeof orderObj.email === 'string' && orderObj.email.trim().includes('@')
        ),
        hasOrderContactNameField,
        hasOrderContactPhoneField,
        customerKeys: customerObj ? Object.keys(customerObj) : [],
        hasCustomerProfileEmailField: Boolean(
          customerObj &&
            typeof customerObj.email === 'string' &&
            customerObj.email.trim().includes('@')
        ),
        lineItemCount: nodes.length,
        firstLineItemKeys: firstNode ? Object.keys(firstNode) : [],
        contactCandidate,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Shopify MCP probe failed',
      };
    } finally {
      try {
        await transport.close();
      } catch {
        // Ignore transport close errors
      }
    }
  }

  private async probeContactConnectivity(
    normalizedOrderName: string
  ): Promise<Record<string, unknown>> {
    const conn = await this.createContactMcpClient();
    if (!conn.ok) {
      return { configured: conn.configured, reason: conn.reason };
    }

    const { client, transport, usesVerifyUrl, usesVerifyKey } = conn;
    try {
      await withTimeout(client.connect(transport), 8_000, 'MCP contact probe connect timeout');
      const toolsList = await withTimeout(
        client.listTools(),
        8_000,
        'MCP contact probe listTools timeout'
      );
      const toolNames = (toolsList.tools || []).map((t) => t.name);

      if (!toolNames.includes('get_order_contact')) {
        return {
          configured: true,
          ok: false,
          reason: 'get_order_contact_not_listed',
          toolNames,
          sameConfigAsLiveLookup: true,
          usesVerifyUrl,
          usesVerifyKey,
        };
      }

      const result = await withTimeout(
        client.callTool({
          name: 'get_order_contact',
          arguments: {
            order_name: normalizedOrderName,
            presence_only: true,
          },
        }),
        8_000,
        'MCP contact probe call timeout'
      );

      if (result.isError) {
        return {
          configured: true,
          ok: false,
          reason: 'mcp_tool_error',
          toolNames,
          sameConfigAsLiveLookup: true,
          usesVerifyUrl,
          usesVerifyKey,
        };
      }

      const contentList = Array.isArray(result.content) ? result.content : [];
      const textPart = contentList.find(
        (item: { type: string; text?: string }): item is { type: 'text'; text: string } =>
          Boolean(item && typeof item === 'object' && item.type === 'text' && 'text' in item)
      );
      const rawText =
        textPart && typeof textPart.text === 'string'
          ? textPart.text
          : result.structuredContent && typeof result.structuredContent === 'object'
            ? JSON.stringify(result.structuredContent)
            : '';

      if (!rawText) {
        return {
          configured: true,
          ok: false,
          reason: 'empty_tool_payload',
          toolNames,
          sameConfigAsLiveLookup: true,
          usesVerifyUrl,
          usesVerifyKey,
        };
      }

      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      const topLevelKeys = parsed && typeof parsed === 'object' ? Object.keys(parsed) : [];
      const booleanFlags =
        parsed && typeof parsed === 'object'
          ? Object.fromEntries(
              Object.entries(parsed).filter(([, val]) => typeof val === 'boolean')
            )
          : {};

      return {
        configured: true,
        ok: true,
        toolNames,
        sameConfigAsLiveLookup: true,
        usesVerifyUrl,
        usesVerifyKey,
        topLevelKeys,
        booleanFlags,
      };
    } catch (err) {
      return {
        configured: true,
        ok: false,
        sameConfigAsLiveLookup: true,
        usesVerifyUrl,
        usesVerifyKey,
        error: err instanceof Error ? err.message : 'Contact probe failed',
      };
    } finally {
      try {
        await transport.close();
      } catch {
        // Ignore transport close errors
      }
    }
  }
}
