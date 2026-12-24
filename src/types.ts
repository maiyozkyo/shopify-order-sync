export interface Env {
  ORDER_SYNC_KV: KVNamespace;
  APP_VERSION?: string;
  SHOPIFY_API_VERSION: string;
  SHOPIFY_SHOP_DOMAIN: string;
  SHIPPING_API_URL: string;
  SHOPIFY_CLIENT_ID: string;
  SHOPIFY_CLIENT_SECRET?: string;
  MOCK_SHIPPING?: string;
  MOCK_FAIL_RATE?: string;
}

export type OrderSyncStatus = "shipping_requested" | "synced" | "failed";

export interface OrderSyncRecord {
  orderId: string;
  status: OrderSyncStatus;
  providerRef?: string;
  error?: string;
  requestedAt: string;
  updatedAt: string;
  eventId?: string;
}

export interface ShopifyOrderPayload {
  id: number | string;
  admin_graphql_api_id?: string;
  name?: string;
  currency?: string;
  total_price?: string;
  line_items?: Array<{
    sku?: string | null;
    quantity?: number;
  }>;
}
