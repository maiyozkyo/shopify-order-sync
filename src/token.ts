import type { Env } from "./types";

const TOKEN_KV_KEY = "shopify:token";
const REFRESH_BUFFER_SECONDS = 5 * 60;
const MIN_KV_TTL_SECONDS = 60;
const DEFAULT_EXPIRES_IN_SECONDS = 86399;

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

interface MemoryTokenCache extends CachedToken {
  cacheKey: string;
}

let memoryCache: MemoryTokenCache | null = null;
let inFlightFetch: Promise<string> | null = null;

/**
 * Retryable error thrown when acquiring a Shopify Admin access token fails.
 * Never includes client_secret, access_token, or raw upstream response bodies.
 */
export class ShopifyTokenError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ShopifyTokenError";
    this.status = status;
  }
}

/**
 * Obtain a Shopify Admin access token via the Dev Dashboard client credentials grant.
 * Caches in isolate memory and Workers KV ("shopify:token") with expiry = expires_in - 5 min.
 * Writes to KV only when a new token is fetched from Shopify.
 */
export async function getShopifyAccessToken(env: Env): Promise<string> {
  const cacheKey = `${env.SHOPIFY_SHOP_DOMAIN}:${env.SHOPIFY_CLIENT_ID}`;
  const now = Date.now();

  if (memoryCache && memoryCache.cacheKey === cacheKey && now < memoryCache.expiresAtMs) {
    return memoryCache.accessToken;
  }

  const kvCached = await env.ORDER_SYNC_KV.get<CachedToken>(TOKEN_KV_KEY, "json");
  if (
    kvCached &&
    typeof kvCached.accessToken === "string" &&
    kvCached.accessToken.length > 0 &&
    typeof kvCached.expiresAtMs === "number" &&
    now < kvCached.expiresAtMs
  ) {
    memoryCache = {
      accessToken: kvCached.accessToken,
      expiresAtMs: kvCached.expiresAtMs,
      cacheKey,
    };
    return kvCached.accessToken;
  }

  if (inFlightFetch) {
    return inFlightFetch;
  }

  inFlightFetch = fetchAndCacheToken(env, cacheKey).finally(() => {
    inFlightFetch = null;
  });

  return inFlightFetch;
}

/**
 * Clear both isolate memory cache and Workers KV token cache (e.g., on Admin 401).
 */
export async function invalidateShopifyToken(env: Env): Promise<void> {
  memoryCache = null;
  await env.ORDER_SYNC_KV.delete(TOKEN_KV_KEY);
}

/**
 * Clear isolate memory cache only (intended for test isolation).
 */
export function clearShopifyTokenMemoryCache(): void {
  memoryCache = null;
  inFlightFetch = null;
}

async function fetchAndCacheToken(env: Env, cacheKey: string): Promise<string> {
  if (!env.SHOPIFY_CLIENT_ID || !env.SHOPIFY_CLIENT_SECRET || !env.SHOPIFY_SHOP_DOMAIN) {
    throw new ShopifyTokenError(500, "Shopify client credentials are not configured");
  }

  const endpoint = `https://${env.SHOPIFY_SHOP_DOMAIN}/admin/oauth/access_token`;
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: env.SHOPIFY_CLIENT_ID,
        client_secret: env.SHOPIFY_CLIENT_SECRET,
      }),
    });
  } catch {
    throw new ShopifyTokenError(502, "Shopify token request failed");
  }

  if (!response.ok) {
    throw new ShopifyTokenError(502, `Shopify token endpoint returned ${response.status}`);
  }

  let data: { access_token?: unknown; expires_in?: unknown };
  try {
    data = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
  } catch {
    throw new ShopifyTokenError(502, "Shopify token response was not valid JSON");
  }

  if (typeof data.access_token !== "string" || data.access_token.length === 0) {
    throw new ShopifyTokenError(502, "Shopify token response missing access_token");
  }

  const rawExpiresIn =
    typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
      ? Math.floor(data.expires_in)
      : DEFAULT_EXPIRES_IN_SECONDS;

  const effectiveTtlSeconds = Math.max(0, rawExpiresIn - REFRESH_BUFFER_SECONDS);
  const expiresAtMs = Date.now() + effectiveTtlSeconds * 1000;
  const record: CachedToken = {
    accessToken: data.access_token,
    expiresAtMs,
  };

  memoryCache = {
    ...record,
    cacheKey,
  };

  if (effectiveTtlSeconds >= MIN_KV_TTL_SECONDS) {
    await env.ORDER_SYNC_KV.put(TOKEN_KV_KEY, JSON.stringify(record), {
      expirationTtl: effectiveTtlSeconds,
    });
  }

  return data.access_token;
}
