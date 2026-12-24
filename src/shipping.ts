import { handleMockShipping } from "./mock";
import type { Env, ShopifyOrderPayload } from "./types";

export interface ShippingResult {
  ok: true;
  providerRef: string;
}

export interface ShippingFailure {
  ok: false;
  error: string;
}

export interface ShippingOptions {
  maxAttempts?: number;
  backoffMs?: number[];
  attemptTimeoutMs?: number;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = [200, 400];
const DEFAULT_ATTEMPT_TIMEOUT_MS = 1000;

/**
 * Call the external shipping API with an Idempotency-Key header.
 * Retries up to 3 times on 5xx, 429, or network/timeout errors with short backoff
 * so total execution fits well inside Shopify's 5-second webhook timeout.
 */
export async function requestShipment(
  env: Env,
  order: ShopifyOrderPayload,
  options: ShippingOptions = {}
): Promise<ShippingResult | ShippingFailure> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  const attemptTimeoutMs = options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
  const orderId = String(order.id);

  const payload = JSON.stringify({
    orderId,
    orderName: order.name ?? `#${orderId}`,
    currency: order.currency ?? "USD",
    totalPrice: order.total_price ?? "0.00",
    items: (order.line_items ?? []).map((item) => ({
      sku: item.sku ?? null,
      quantity: item.quantity ?? 1,
    })),
  });

  let lastError = "shipping_request_failed";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response =
        env.SHIPPING_API_URL === "internal:mock"
          ? await handleMockShipping(
              new Request("https://internal.mock/mock-shipping/shipments", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "Idempotency-Key": orderId,
                },
                body: payload,
              }),
              env,
              "/mock-shipping/shipments"
            )
          : await fetch(env.SHIPPING_API_URL, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Idempotency-Key": orderId,
              },
              body: payload,
              signal: AbortSignal.timeout(attemptTimeoutMs),
            });

      if (response.ok) {
        const data = (await response.json()) as { providerRef?: unknown };
        if (typeof data.providerRef === "string" && data.providerRef.length > 0) {
          return { ok: true, providerRef: data.providerRef };
        }
        lastError = "invalid_shipping_response";
      } else {
        lastError = `shipping_http_${response.status}`;
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          return { ok: false, error: lastError };
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        lastError = "shipping_timeout";
      } else {
        lastError = "shipping_network_error";
      }
    }

    if (attempt < maxAttempts) {
      const delay = backoffMs[attempt - 1] ?? backoffMs[backoffMs.length - 1] ?? 200;
      if (delay > 0) {
        await sleep(delay);
      }
    }
  }

  return { ok: false, error: lastError };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
