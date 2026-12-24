import { verifyShopifyHmac } from "./hmac";
import { handleMockShipping } from "./mock";
import { requestShipment } from "./shipping";
import { ShopifyAdminRetryableError, updateShopifyOrderSyncStatus } from "./shopify";
import type { Env, OrderSyncRecord, ShopifyOrderPayload } from "./types";

export function createApp() {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      const { pathname } = url;

      if (request.method === "GET" && pathname === "/health") {
        return jsonResponse(
          {
            ok: true,
            version: env.APP_VERSION ?? "1.0.0",
          },
          200
        );
      }

      if (pathname === "/mock-shipping" || pathname === "/mock-shipping/shipments") {
        return handleMockShipping(request, env, pathname);
      }

      if (request.method === "POST" && pathname === "/webhooks/orders-create") {
        return handleOrdersCreateWebhook(request, env);
      }

      return jsonResponse({ error: "not_found" }, 404);
    },
  };
}

async function handleOrdersCreateWebhook(request: Request, env: Env): Promise<Response> {
  if (
    !env.SHOPIFY_CLIENT_ID ||
    !env.SHOPIFY_CLIENT_SECRET ||
    !env.SHOPIFY_SHOP_DOMAIN ||
    !env.SHIPPING_API_URL
  ) {
    return jsonResponse({ error: "service_misconfigured" }, 500);
  }

  const rawBody = await request.arrayBuffer();
  const hmacHeader = request.headers.get("X-Shopify-Hmac-Sha256");
  const isValidHmac = await verifyShopifyHmac(rawBody, hmacHeader, env.SHOPIFY_CLIENT_SECRET);
  if (!isValidHmac) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  const order = parseOrderPayload(rawBody);
  if (!order) {
    return jsonResponse({ error: "invalid_payload" }, 400);
  }

  const orderId = String(order.id);
  const orderGid = order.admin_graphql_api_id ?? `gid://shopify/Order/${orderId}`;
  const eventId =
    request.headers.get("X-Shopify-Event-Id")?.trim() ??
    request.headers.get("X-Shopify-Webhook-Id")?.trim() ??
    undefined;

  const kvKey = `order:${orderId}`;
  const existing = await env.ORDER_SYNC_KV.get<OrderSyncRecord>(kvKey, "json");

  if (existing?.status === "synced") {
    return jsonResponse({ ok: true, status: "synced", duplicate: true }, 200);
  }

  if (existing?.status === "failed") {
    return jsonResponse({ ok: true, status: "failed", duplicate: true }, 200);
  }

  const now = new Date().toISOString();
  let providerRef = existing?.providerRef;
  let requestedAt = existing?.requestedAt ?? now;

  // If KV already has shipping_requested, do NOT call the shipping API again.
  if (existing?.status !== "shipping_requested" || !providerRef) {
    const shippingResult = await requestShipment(env, order);
    if (!shippingResult.ok) {
      const failedAt = new Date().toISOString();
      try {
        await updateShopifyOrderSyncStatus(env, orderGid, "shipping-sync-failed", {
          status: "failed",
          error: shippingResult.error,
          failedAt,
        });
      } catch (err) {
        if (err instanceof ShopifyAdminRetryableError) {
          return jsonResponse({ error: "upstream_retry" }, 502);
        }
        return jsonResponse({ error: "admin_update_failed" }, 502);
      }

      const failedRecord: OrderSyncRecord = {
        orderId,
        status: "failed",
        error: shippingResult.error,
        requestedAt: now,
        updatedAt: failedAt,
        eventId,
      };
      await env.ORDER_SYNC_KV.put(kvKey, JSON.stringify(failedRecord));
      return jsonResponse({ ok: true, status: "failed" }, 200);
    }

    providerRef = shippingResult.providerRef;
    requestedAt = new Date().toISOString();
    const requestedRecord: OrderSyncRecord = {
      orderId,
      status: "shipping_requested",
      providerRef,
      requestedAt,
      updatedAt: requestedAt,
      eventId,
    };
    await env.ORDER_SYNC_KV.put(kvKey, JSON.stringify(requestedRecord));
  }

  const syncedAt = new Date().toISOString();
  try {
    await updateShopifyOrderSyncStatus(env, orderGid, "shipping-synced", {
      status: "synced",
      providerRef,
      syncedAt,
    });
  } catch (err) {
    if (err instanceof ShopifyAdminRetryableError) {
      return jsonResponse({ error: "upstream_retry" }, 502);
    }
    return jsonResponse({ error: "admin_update_failed" }, 502);
  }

  const syncedRecord: OrderSyncRecord = {
    orderId,
    status: "synced",
    providerRef,
    requestedAt,
    updatedAt: syncedAt,
    eventId,
  };
  await env.ORDER_SYNC_KV.put(kvKey, JSON.stringify(syncedRecord));

  return jsonResponse({ ok: true, status: "synced", providerRef }, 200);
}

function parseOrderPayload(rawBody: ArrayBuffer): ShopifyOrderPayload | null {
  try {
    const text = new TextDecoder().decode(rawBody);
    if (!text.startsWith("{")) {
      return null;
    }
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const candidate = parsed as Partial<ShopifyOrderPayload>;
    if (
      (typeof candidate.id !== "number" && typeof candidate.id !== "string") ||
      String(candidate.id).trim().length === 0
    ) {
      return null;
    }
    return candidate as ShopifyOrderPayload;
  } catch {
    return null;
  }
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export default createApp();
