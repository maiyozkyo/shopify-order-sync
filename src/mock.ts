import type { Env } from "./types";

interface MockShipmentRecord {
  providerRef: string;
  createdAt: string;
}

/**
 * Built-in mock shipping provider, enabled only when MOCK_SHIPPING === "1".
 * Respects Idempotency-Key and simulates transient failures via MOCK_FAIL_RATE.
 */
export async function handleMockShipping(
  request: Request,
  env: Env,
  pathname: string
): Promise<Response> {
  if (env.MOCK_SHIPPING !== "1") {
    return jsonResponse({ error: "not_found" }, 404);
  }

  if (request.method === "GET" && pathname === "/mock-shipping") {
    return jsonResponse({ ok: true, mock: true }, 200);
  }

  if (request.method === "POST" && pathname === "/mock-shipping/shipments") {
    const idempotencyKey = request.headers.get("Idempotency-Key")?.trim();
    if (!idempotencyKey) {
      return jsonResponse({ error: "missing_idempotency_key" }, 400);
    }

    const kvKey = `mock:shipment:${idempotencyKey}`;
    const existing = await env.ORDER_SYNC_KV.get<MockShipmentRecord>(kvKey, "json");
    if (existing) {
      return jsonResponse(
        {
          providerRef: existing.providerRef,
          status: "accepted",
          idempotentReplay: true,
        },
        200
      );
    }

    const failRate = parseFailRate(env.MOCK_FAIL_RATE);
    if (failRate > 0 && Math.random() < failRate) {
      return jsonResponse({ error: "mock_upstream_unavailable" }, 500);
    }

    const record: MockShipmentRecord = {
      providerRef: `MOCK-SHP-${idempotencyKey}`,
      createdAt: new Date().toISOString(),
    };
    await env.ORDER_SYNC_KV.put(kvKey, JSON.stringify(record));

    return jsonResponse(
      {
        providerRef: record.providerRef,
        status: "accepted",
        idempotentReplay: false,
      },
      201
    );
  }

  return jsonResponse({ error: "not_found" }, 404);
}

function parseFailRate(raw: string | undefined): number {
  if (!raw) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(parsed, 1);
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
