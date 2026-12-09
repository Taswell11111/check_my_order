import type { StoreIntegrationConfig } from '../config/storeConfig.ts';

export interface SecretManagerStatus {
  gcpProjectId: string;
  gcpProjectNumber: string;
  returnGoSecretReady: boolean;
  parcelNinjaSecretReady: boolean;
  freshdeskSecretReady: boolean;
  shopifyMcpSecretReady: boolean;
  shopifyMcpVerifySecretReady: boolean;
  shopifyMcpContactSecretReady: boolean;
}

/**
 * Server-side credential provider targeting GCP project weighty-arch-484310-b1 (213185505458).
 * Reads server-side environment credentials and never exposes or logs secret payloads.
 */
export class SecretManagerService {
  private readonly config: StoreIntegrationConfig;

  constructor(config: StoreIntegrationConfig) {
    this.config = config;
  }

  public async getReturnGoApiKey(): Promise<string | null> {
    return process.env.RETURNGO_API_KEY?.trim() || null;
  }

  public async getFreshdeskApiKey(): Promise<string | null> {
    return process.env.FRESHDESK_API_KEY?.trim() || null;
  }

  public async getShopifyMcpKey(): Promise<string | null> {
    return process.env.JEEP_SHOPIFY_MCP_KEY?.trim() || null;
  }

  public async getShopifyMcpVerifyKey(): Promise<string | null> {
    return process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY?.trim() || null;
  }

  public async getShopifyMcpContactKey(): Promise<string | null> {
    return process.env.JEEP_SHOPIFY_MCP_CONTACT_KEY?.trim() || null;
  }

  public async getParcelNinjaCredentials(): Promise<{
    username: string;
    password: string;
    storeId: string;
  } | null> {
    const username = process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME?.trim();
    const password = process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD?.trim();
    const storeId = this.config.parcelNinjaStoreId;
    if (username && password && storeId) {
      return { username, password, storeId };
    }
    return null;
  }

  public async getStatus(): Promise<SecretManagerStatus> {
    return {
      gcpProjectId: this.config.gcpProjectId,
      gcpProjectNumber: this.config.gcpProjectNumber,
      returnGoSecretReady: Boolean(process.env.RETURNGO_API_KEY?.trim()),
      parcelNinjaSecretReady: Boolean(
        process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME?.trim() &&
          process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD?.trim() &&
          this.config.parcelNinjaStoreId
      ),
      freshdeskSecretReady: Boolean(process.env.FRESHDESK_API_KEY?.trim()),
      shopifyMcpSecretReady: Boolean(process.env.JEEP_SHOPIFY_MCP_KEY?.trim()),
      shopifyMcpVerifySecretReady: Boolean(process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY?.trim()),
      shopifyMcpContactSecretReady: Boolean(process.env.JEEP_SHOPIFY_MCP_CONTACT_KEY?.trim()),
    };
  }
}
