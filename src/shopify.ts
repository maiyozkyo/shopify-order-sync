import { getShopifyAccessToken, invalidateShopifyToken, ShopifyTokenError } from "./token";
import type { Env } from "./types";

export class ShopifyAdminRetryableError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ShopifyAdminRetryableError";
    this.status = status;
  }
}

const ORDER_SYNC_MUTATION = `
  mutation OrderSyncUpdate($id: ID!, $tags: [String!]!, $metafields: [MetafieldsSetInput!]!) {
    tagsAdd(id: $id, tags: $tags) {
      userErrors {
        field
        message
      }
    }
    metafieldsSet(metafields: $metafields) {
      userErrors {
        field
        message
      }
    }
  }
`;

/**
 * Write sync tag ("shipping-synced" or "shipping-sync-failed") and order_sync.status
 * metafield via Shopify Admin GraphQL API. Throws ShopifyAdminRetryableError on 429/5xx
 * or token acquisition failures; on 401, invalidates cached token and retries once.
 */
export async function updateShopifyOrderSyncStatus(
  env: Env,
  orderGid: string,
  tag: "shipping-synced" | "shipping-sync-failed",
  metafieldValue: Record<string, unknown>
): Promise<void> {
  let token = await acquireTokenOrThrowRetryable(env);
  let response = await sendAdminGraphql(env, token, orderGid, tag, metafieldValue);

  if (response.status === 401) {
    await invalidateShopifyToken(env);
    token = await acquireTokenOrThrowRetryable(env);
    response = await sendAdminGraphql(env, token, orderGid, tag, metafieldValue);
  }

  if (response.status === 429 || response.status >= 500) {
    throw new ShopifyAdminRetryableError(
      response.status,
      `Shopify Admin API returned ${response.status}`
    );
  }

  if (!response.ok) {
    throw new Error(`Shopify Admin API failed with ${response.status}`);
  }

  const result = (await response.json()) as {
    errors?: Array<{ message?: string }>;
    data?: {
      tagsAdd?: { userErrors?: Array<{ message?: string }> };
      metafieldsSet?: { userErrors?: Array<{ message?: string }> };
    };
  };

  if (result.errors && result.errors.length > 0) {
    throw new ShopifyAdminRetryableError(502, "Shopify Admin GraphQL error");
  }

  const tagErrors = result.data?.tagsAdd?.userErrors ?? [];
  const metafieldErrors = result.data?.metafieldsSet?.userErrors ?? [];
  if (tagErrors.length > 0 || metafieldErrors.length > 0) {
    throw new Error("Shopify Admin mutation userErrors");
  }
}

async function acquireTokenOrThrowRetryable(env: Env): Promise<string> {
  try {
    return await getShopifyAccessToken(env);
  } catch (err) {
    if (err instanceof ShopifyTokenError) {
      throw new ShopifyAdminRetryableError(err.status, err.message);
    }
    throw new ShopifyAdminRetryableError(502, "Shopify token acquisition failed");
  }
}

async function sendAdminGraphql(
  env: Env,
  accessToken: string,
  orderGid: string,
  tag: "shipping-synced" | "shipping-sync-failed",
  metafieldValue: Record<string, unknown>
): Promise<Response> {
  const endpoint = `https://${env.SHOPIFY_SHOP_DOMAIN}/admin/api/${env.SHOPIFY_API_VERSION}/graphql.json`;

  return fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": accessToken,
    },
    body: JSON.stringify({
      query: ORDER_SYNC_MUTATION,
      variables: {
        id: orderGid,
        tags: [tag],
        metafields: [
          {
            ownerId: orderGid,
            namespace: "order_sync",
            key: "status",
            type: "json",
            value: JSON.stringify(metafieldValue),
          },
        ],
      },
    }),
  });
}
