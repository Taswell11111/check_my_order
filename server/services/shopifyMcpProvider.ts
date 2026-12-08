import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {
  CustomerShopifyOrderSectionDTO,
  CustomerShopifyProductDTO,
} from '../../src/types/portal.ts';
import type { StoreIntegrationConfig } from '../config/storeConfig.ts';
import type { SecretManagerService } from './secretManager.ts';

export interface ShopifyMcpOrderProvider {
  getOrderForVerifiedOrder(orderNumber: string): Promise<CustomerShopifyOrderSectionDTO>;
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

interface RawShopifyOrderPayload {
  order?: {
    id?: string;
    name?: string;
    createdAt?: string | null;
    lineItems?: {
      nodes?: RawShopifyLineItemNode[] | null;
      pageInfo?: {
        hasNextPage?: boolean;
      } | null;
    } | null;
  } | null;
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
  const orderName =
    typeof order.name === 'string' && order.name.trim()
      ? normalizeShopifyOrderName(order.name)
      : fallbackOrderName;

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
      products,
      hasNextPage: Boolean(order.lineItems?.pageInfo?.hasNextPage),
    },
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
}
