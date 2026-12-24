import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { clearShopifyTokenMemoryCache } from "../src/token";
import type { Env, OrderSyncRecord } from "../src/types";

const testEnv = env as unknown as Env;

const TEST_SECRET = "test-shopify-secret";

async function signBody(body: string, secret = TEST_SECRET): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  const bytes = new Uint8Array(sig);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function makeOrderBody(orderId: number | string, name = "#1001"): string {
  return JSON.stringify({
    id: orderId,
    admin_graphql_api_id: `gid://shopify/Order/${orderId}`,
    name,
    currency: "USD",
    total_price: "28.50",
    line_items: [{ sku: "MIST-ROAST-250G", quantity: 1 }],
  });
}

async function sendWebhook(
  body: string,
  options: { hmac?: string; eventId?: string } = {}
): Promise<Response> {
  const hmac = options.hmac ?? (await signBody(body));
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Shopify-Hmac-Sha256": hmac,
  };
  if (options.eventId) {
    headers["X-Shopify-Event-Id"] = options.eventId;
  }
  const req = new Request("https://worker.example/webhooks/orders-create", {
    method: "POST",
    headers,
    body,
  });
  return app.fetch(req, testEnv);
}

function adminSuccessResponse(): Response {
  return new Response(
    JSON.stringify({
      data: {
        tagsAdd: { userErrors: [] },
        metafieldsSet: { userErrors: [] },
      },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function tokenSuccessResponse(accessToken = "shpat_test_token", expiresIn = 86399): Response {
  return new Response(
    JSON.stringify({
      access_token: accessToken,
      scope: "read_orders,write_orders",
      expires_in: expiresIn,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

describe("shopify-order-sync", () => {
  afterEach(async () => {
    clearShopifyTokenMemoryCache();
    await testEnv.ORDER_SYNC_KV.delete("shopify:token");
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("GET /health returns ok and version without external calls", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res = await app.fetch(new Request("https://worker.example/health"), testEnv);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, version: "1.0.0" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects invalid HMAC with 401 and makes no external or KV calls", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const body = makeOrderBody(10001);
    const res = await sendWebhook(body, { hmac: "invalid-hmac-signature" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await testEnv.ORDER_SYNC_KV.get("order:10001")).toBeNull();
  });

  it("rejects malformed JSON body with 400 after valid HMAC", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const badBody = "{not-valid-json";
    const res = await sendWebhook(badBody);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_payload" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("syncs a new order, tags shipping-synced, writes metafield, and deduplicates repeat webhook", async () => {
    let shippingCalls = 0;
    let adminCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === testEnv.SHIPPING_API_URL) {
        shippingCalls++;
        const headers = new Headers(init?.headers);
        expect(headers.get("Idempotency-Key")).toBe("10002");
        return new Response(JSON.stringify({ providerRef: "SHP-10002" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/admin/oauth/access_token")) {
        return tokenSuccessResponse();
      }
      if (url.includes("/admin/api/2026-10/graphql.json")) {
        adminCalls++;
        const payload = String(init?.body ?? "");
        expect(payload).toContain("shipping-synced");
        expect(payload).toContain("SHP-10002");
        return adminSuccessResponse();
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const body = makeOrderBody(10002);
    const first = await sendWebhook(body, { eventId: "evt-10002" });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      ok: true,
      status: "synced",
      providerRef: "SHP-10002",
    });

    const record = await testEnv.ORDER_SYNC_KV.get<OrderSyncRecord>("order:10002", "json");
    expect(record?.status).toBe("synced");
    expect(record?.providerRef).toBe("SHP-10002");

    // Duplicate delivery with same order id / event id must not call shipping or Admin API
    const duplicate = await sendWebhook(body, { eventId: "evt-10002" });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({
      ok: true,
      status: "synced",
      duplicate: true,
    });
    expect(shippingCalls).toBe(1);
    expect(adminCalls).toBe(1);
  });

  it("retries transient 500 from shipping API and succeeds when shipping API recovers", async () => {
    let shippingCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === testEnv.SHIPPING_API_URL) {
        shippingCalls++;
        if (shippingCalls === 1) {
          return new Response(JSON.stringify({ error: "temporary_error" }), { status: 500 });
        }
        return new Response(JSON.stringify({ providerRef: "SHP-10003" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/admin/oauth/access_token")) {
        return tokenSuccessResponse();
      }
      if (url.includes("/admin/api/2026-10/graphql.json")) {
        return adminSuccessResponse();
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await sendWebhook(makeOrderBody(10003));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      status: "synced",
      providerRef: "SHP-10003",
    });
    expect(shippingCalls).toBe(2);
  });

  it("tags shipping-sync-failed when shipping API fails all 3 attempts", async () => {
    let shippingCalls = 0;
    let capturedGraphqlBody = "";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === testEnv.SHIPPING_API_URL) {
        shippingCalls++;
        return new Response("upstream error", { status: 500 });
      }
      if (url.includes("/admin/oauth/access_token")) {
        return tokenSuccessResponse();
      }
      if (url.includes("/admin/api/2026-10/graphql.json")) {
        capturedGraphqlBody = String(init?.body ?? "");
        return adminSuccessResponse();
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await sendWebhook(makeOrderBody(10004));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: "failed" });
    expect(shippingCalls).toBe(3);
    expect(capturedGraphqlBody).toContain("shipping-sync-failed");

    const record = await testEnv.ORDER_SYNC_KV.get<OrderSyncRecord>("order:10004", "json");
    expect(record?.status).toBe("failed");
  });

  it("handles shipping API timeout/network errors and tags shipping-sync-failed", async () => {
    let shippingCalls = 0;
    let capturedGraphqlBody = "";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === testEnv.SHIPPING_API_URL) {
        shippingCalls++;
        const err = new Error("Request timed out");
        err.name = "TimeoutError";
        throw err;
      }
      if (url.includes("/admin/oauth/access_token")) {
        return tokenSuccessResponse();
      }
      if (url.includes("/admin/api/2026-10/graphql.json")) {
        capturedGraphqlBody = String(init?.body ?? "");
        return adminSuccessResponse();
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await sendWebhook(makeOrderBody(10005));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: "failed" });
    expect(shippingCalls).toBe(3);
    expect(capturedGraphqlBody).toContain("shipping-sync-failed");
  });

  it("returns 502 on Admin API 429 and does not re-call shipping API on retry (crash halfway)", async () => {
    let shippingCalls = 0;
    let adminCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === testEnv.SHIPPING_API_URL) {
        shippingCalls++;
        return new Response(JSON.stringify({ providerRef: "SHP-10006" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/admin/oauth/access_token")) {
        return tokenSuccessResponse();
      }
      if (url.includes("/admin/api/2026-10/graphql.json")) {
        adminCalls++;
        if (adminCalls === 1) {
          return new Response(JSON.stringify({ errors: "Throttled" }), { status: 429 });
        }
        return adminSuccessResponse();
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const body = makeOrderBody(10006);
    const first = await sendWebhook(body, { eventId: "evt-10006" });
    expect(first.status).toBe(502);
    expect(shippingCalls).toBe(1);
    expect(adminCalls).toBe(1);

    const midRecord = await testEnv.ORDER_SYNC_KV.get<OrderSyncRecord>("order:10006", "json");
    expect(midRecord?.status).toBe("shipping_requested");
    expect(midRecord?.providerRef).toBe("SHP-10006");

    // Second delivery (Shopify retry): Admin API succeeds; shipping API must NOT be called again
    const second = await sendWebhook(body, { eventId: "evt-10006" });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({
      ok: true,
      status: "synced",
      providerRef: "SHP-10006",
    });
    expect(shippingCalls).toBe(1);
    expect(adminCalls).toBe(2);

    const finalRecord = await testEnv.ORDER_SYNC_KV.get<OrderSyncRecord>("order:10006", "json");
    expect(finalRecord?.status).toBe("synced");
  });

  it("mock shipping routes are disabled unless MOCK_SHIPPING=1 and respect Idempotency-Key", async () => {
    const disabledRes = await app.fetch(
      new Request("https://worker.example/mock-shipping"),
      testEnv
    );
    expect(disabledRes.status).toBe(404);

    const mockEnv: Env = { ...testEnv, MOCK_SHIPPING: "1", MOCK_FAIL_RATE: "0" };
    const enabledRes = await app.fetch(
      new Request("https://worker.example/mock-shipping"),
      mockEnv
    );
    expect(enabledRes.status).toBe(200);

    const shipReq1 = new Request("https://worker.example/mock-shipping/shipments", {
      method: "POST",
      headers: { "Idempotency-Key": "order-999" },
      body: "{}",
    });
    const shipRes1 = await app.fetch(shipReq1, mockEnv);
    expect(shipRes1.status).toBe(201);
    const data1 = (await shipRes1.json()) as { providerRef: string; idempotentReplay: boolean };
    expect(data1.idempotentReplay).toBe(false);

    const shipReq2 = new Request("https://worker.example/mock-shipping/shipments", {
      method: "POST",
      headers: { "Idempotency-Key": "order-999" },
      body: "{}",
    });
    const shipRes2 = await app.fetch(shipReq2, mockEnv);
    expect(shipRes2.status).toBe(200);
    const data2 = (await shipRes2.json()) as { providerRef: string; idempotentReplay: boolean };
    expect(data2.providerRef).toBe(data1.providerRef);
    expect(data2.idempotentReplay).toBe(true);
  });

  it("reuses cached access token across orders without calling token endpoint again", async () => {
    let tokenCalls = 0;
    let adminCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === testEnv.SHIPPING_API_URL) {
        return new Response(JSON.stringify({ providerRef: "SHP-CACHE" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/admin/oauth/access_token")) {
        tokenCalls++;
        expect(init?.method).toBe("POST");
        const headers = new Headers(init?.headers);
        expect(headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
        const params = new URLSearchParams(String(init?.body ?? ""));
        expect(params.get("grant_type")).toBe("client_credentials");
        expect(params.get("client_id")).toBe(testEnv.SHOPIFY_CLIENT_ID);
        expect(params.get("client_secret")).toBe(testEnv.SHOPIFY_CLIENT_SECRET);
        expect(params.has("scope")).toBe(false);
        return tokenSuccessResponse("shpat_cached_1", 86399);
      }
      if (url.includes("/admin/api/2026-10/graphql.json")) {
        adminCalls++;
        const headers = new Headers(init?.headers);
        expect(headers.get("X-Shopify-Access-Token")).toBe("shpat_cached_1");
        return adminSuccessResponse();
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const first = await sendWebhook(makeOrderBody(10007), { eventId: "evt-10007" });
    expect(first.status).toBe(200);
    expect(tokenCalls).toBe(1);

    const kvPutSpy = vi.spyOn(testEnv.ORDER_SYNC_KV, "put");

    // Second order in same isolate reuses memory cache
    const second = await sendWebhook(makeOrderBody(10008), { eventId: "evt-10008" });
    expect(second.status).toBe(200);
    expect(tokenCalls).toBe(1);
    expect(adminCalls).toBe(2);
    expect(kvPutSpy).not.toHaveBeenCalledWith("shopify:token", expect.anything(), expect.anything());

    // Simulate fresh isolate by clearing memory cache: KV "shopify:token" is reused without calling token endpoint or rewriting KV
    clearShopifyTokenMemoryCache();
    const third = await sendWebhook(makeOrderBody(10009), { eventId: "evt-10009" });
    expect(third.status).toBe(200);
    expect(tokenCalls).toBe(1);
    expect(adminCalls).toBe(3);
    expect(kvPutSpy).not.toHaveBeenCalledWith("shopify:token", expect.anything(), expect.anything());
  });

  it("refreshes access token when cached token expires", async () => {
    let tokenCalls = 0;
    let currentTime = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => currentTime);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === testEnv.SHIPPING_API_URL) {
        return new Response(JSON.stringify({ providerRef: "SHP-EXP" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/admin/oauth/access_token")) {
        tokenCalls++;
        return tokenSuccessResponse(`shpat_token_${tokenCalls}`, 86399);
      }
      if (url.includes("/admin/api/2026-10/graphql.json")) {
        const headers = new Headers(init?.headers);
        expect(headers.get("X-Shopify-Access-Token")).toBe(`shpat_token_${tokenCalls}`);
        return adminSuccessResponse();
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const first = await sendWebhook(makeOrderBody(10010), { eventId: "evt-10010" });
    expect(first.status).toBe(200);
    expect(tokenCalls).toBe(1);

    // Advance past (86399 - 300) seconds = 86099s
    currentTime += 86_100 * 1000;

    const second = await sendWebhook(makeOrderBody(10011), { eventId: "evt-10011" });
    expect(second.status).toBe(200);
    expect(tokenCalls).toBe(2);
  });

  it("invalidates token cache and retries once when Admin API returns 401", async () => {
    let tokenCalls = 0;
    let adminCalls = 0;
    let shippingCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === testEnv.SHIPPING_API_URL) {
        shippingCalls++;
        return new Response(JSON.stringify({ providerRef: "SHP-10012" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/admin/oauth/access_token")) {
        tokenCalls++;
        return tokenSuccessResponse(`shpat_v${tokenCalls}`, 86399);
      }
      if (url.includes("/admin/api/2026-10/graphql.json")) {
        adminCalls++;
        const headers = new Headers(init?.headers);
        if (adminCalls === 1) {
          expect(headers.get("X-Shopify-Access-Token")).toBe("shpat_v1");
          return new Response(JSON.stringify({ errors: "Invalid API key or access token" }), {
            status: 401,
          });
        }
        expect(headers.get("X-Shopify-Access-Token")).toBe("shpat_v2");
        return adminSuccessResponse();
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await sendWebhook(makeOrderBody(10012), { eventId: "evt-10012" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      status: "synced",
      providerRef: "SHP-10012",
    });
    expect(shippingCalls).toBe(1);
    expect(tokenCalls).toBe(2);
    expect(adminCalls).toBe(2);
  });

  it("returns 5xx on token endpoint error and does not re-call shipping API on retry", async () => {
    let tokenCalls = 0;
    let shippingCalls = 0;
    let adminCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === testEnv.SHIPPING_API_URL) {
        shippingCalls++;
        return new Response(JSON.stringify({ providerRef: "SHP-10013" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/admin/oauth/access_token")) {
        tokenCalls++;
        if (tokenCalls === 1) {
          return new Response("upstream_secret_or_internal_detail", { status: 500 });
        }
        return tokenSuccessResponse("shpat_recovered", 86399);
      }
      if (url.includes("/admin/api/2026-10/graphql.json")) {
        adminCalls++;
        return adminSuccessResponse();
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const body = makeOrderBody(10013);
    const first = await sendWebhook(body, { eventId: "evt-10013" });
    expect(first.status).toBe(502);
    const firstJson = (await first.json()) as { error: string };
    expect(firstJson).toEqual({ error: "upstream_retry" });
    expect(shippingCalls).toBe(1);
    expect(tokenCalls).toBe(1);
    expect(adminCalls).toBe(0);

    const midRecord = await testEnv.ORDER_SYNC_KV.get<OrderSyncRecord>("order:10013", "json");
    expect(midRecord?.status).toBe("shipping_requested");
    expect(midRecord?.providerRef).toBe("SHP-10013");

    // Shopify retries the webhook: token endpoint recovers, shipping API is NOT called again
    const second = await sendWebhook(body, { eventId: "evt-10013" });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({
      ok: true,
      status: "synced",
      providerRef: "SHP-10013",
    });
    expect(shippingCalls).toBe(1);
    expect(tokenCalls).toBe(2);
    expect(adminCalls).toBe(1);

    const finalRecord = await testEnv.ORDER_SYNC_KV.get<OrderSyncRecord>("order:10013", "json");
    expect(finalRecord?.status).toBe("synced");
  });

  it("calls built-in mock directly when SHIPPING_API_URL is internal:mock without fetch()", async () => {
    const internalEnv: Env = {
      ...testEnv,
      SHIPPING_API_URL: "internal:mock",
      MOCK_SHIPPING: "1",
      MOCK_FAIL_RATE: "0",
    };
    let adminCalls = 0;

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/admin/oauth/access_token")) {
        return tokenSuccessResponse();
      }
      if (url.includes("/admin/api/2026-10/graphql.json")) {
        adminCalls++;
        const payload = String(init?.body ?? "");
        expect(payload).toContain("shipping-synced");
        expect(payload).toContain("MOCK-SHP-10014");
        return adminSuccessResponse();
      }
      throw new Error(`Unexpected external fetch: ${url}`);
    });

    const body = makeOrderBody(10014);
    const hmac = await signBody(body);
    const req = new Request("https://worker.example/webhooks/orders-create", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Hmac-Sha256": hmac,
        "X-Shopify-Event-Id": "evt-10014",
      },
      body,
    });

    const res = await app.fetch(req, internalEnv);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      status: "synced",
      providerRef: "MOCK-SHP-10014",
    });
    expect(adminCalls).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2); // token + admin graphql only, no shipping fetch
  });
});
