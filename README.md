# Shopify Order Sync (Cloudflare Worker)

A lightweight, idempotent Shopify `orders/create` webhook processor built on Cloudflare Workers and Workers KV for the Mistline Coffee demo store.

## What & Why

When an order is created in Shopify, this Worker:
1. Verifies the raw request body against `X-Shopify-Hmac-Sha256` using constant-time comparison.
2. Uses Workers KV (`order:<orderId>`) as an idempotency state machine (`shipping_requested` -> `synced` / `failed`) so duplicate webhooks or mid-flight retries never double-ship an order.
3. Forwards the shipment request to `SHIPPING_API_URL` with `Idempotency-Key: <orderId>`, retrying up to 3 times with short backoff (< 2s total) to fit inside Shopify's 5-second webhook timeout.
4. Updates the Shopify order via Admin GraphQL (`tagsAdd` + `metafieldsSet` in namespace `order_sync`, key `status`):
   - On shipping success: adds tag `shipping-synced` and writes `{ status: "synced", providerRef, syncedAt }`.
   - On shipping failure after 3 attempts: adds tag `shipping-sync-failed` and writes `{ status: "failed", error, failedAt }`.
   - On Shopify Admin `429`/`5xx`: returns `502` so Shopify retries; on retry, KV shows `shipping_requested`, so the Worker skips the shipping API and only retries the Shopify Admin tag/metafield write.

## Architecture

```text
Shopify (orders/create)
   |
   | POST /webhooks/orders-create (X-Shopify-Hmac-Sha256)
   v
[Cloudflare Worker]
   |-- 1. Constant-time HMAC-SHA256 check (401 on mismatch)
   |-- 2. KV lookup: order:<orderId>
   |      |-- synced / failed ---------> 200 OK (duplicate ignored)
   |      |-- shipping_requested ------> skip shipping API, go to step 4
   |      +-- none --------------------> step 3
   |-- 3. POST SHIPPING_API_URL (Idempotency-Key: <orderId>, max 3 tries)
   |      |-- ok ---> KV put shipping_requested -> step 4
   |      +-- fail -> Admin GraphQL tag "shipping-sync-failed" -> KV put failed -> 200 OK
   +-- 4. Admin GraphQL: tagsAdd "shipping-synced" + metafieldsSet (order_sync.status)
          |-- 200 ---> KV put synced -> 200 OK
          +-- 429/5xx -> 502 Bad Gateway (Shopify retries)
```

## Setup on a Shopify Dev Store

1. **Create an app in the Shopify Dev Dashboard**:
   - Open the Dev Dashboard -> **Apps** -> create an app (same organization as your dev store).
   - Configure access scopes: `read_orders,write_orders`.
   - Subscribe to the `orders/create` webhook pointing to `https://<your-worker>.workers.dev/webhooks/orders-create` (or configure `shopify.app.toml`).
   - Install the app onto your dev store (e.g. `mistline-coffee-demo.myshopify.com`).
   - Under the app's **Settings**, copy the **Client ID** and **Client secret**.
2. **Create a Workers KV namespace** and update `[[kv_namespaces]]` in `wrangler.toml`.
3. **Configure environment variables** in `wrangler.toml`:
   - Set `SHOPIFY_API_VERSION`, `SHOPIFY_SHOP_DOMAIN`, `SHOPIFY_CLIENT_ID`, and `SHIPPING_API_URL`.
4. **Set the Client Secret via Wrangler** (never commit secrets to git):
   ```bash
   npx wrangler secret put SHOPIFY_CLIENT_SECRET
   ```
   `SHOPIFY_CLIENT_SECRET` is used both to verify `X-Shopify-Hmac-Sha256` on incoming webhooks and to exchange `SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET` for a 24-hour Admin access token (`POST /admin/oauth/access_token`, cached in isolate memory + KV key `shopify:token` for `expires_in - 300` seconds).
5. **Local development**:
   ```bash
   cp .dev.vars.example .dev.vars
   # Fill in .dev.vars for local testing
   npx wrangler dev
   ```
   When `MOCK_SHIPPING=1`, `/mock-shipping` and `POST /mock-shipping/shipments` are enabled locally and respect `Idempotency-Key` and `MOCK_FAIL_RATE`.
6. **Shopify app config**: update `shopify.app.toml` with your app's `client_id` and deployed Worker URL, with `read_orders,write_orders` scopes and `orders/create` webhook subscription.

## Running Tests

```bash
npm install
npm test
npx tsc --noEmit
```

## Design Notes (Official Docs)

- **Cloudflare Workers CPU limits** ([Workers Limits](https://developers.cloudflare.com/workers/platform/limits/)):
  > "CPU time measures how long the CPU spends executing your Worker code. Waiting on network requests (such as fetch() calls, KV reads, or database queries) does not count toward CPU time."
  > "CPU time per HTTP request: Workers Free: 10 ms | Workers Paid: 5 min (default: 30 seconds)"
  Because HMAC verification and JSON parsing take sub-millisecond CPU time and `fetch()` / KV I/O waiting does not count toward CPU time, the Worker fits comfortably within the 10 ms Free plan CPU limit.

- **Cloudflare Workers KV limits** ([KV Limits](https://developers.cloudflare.com/kv/platform/limits/)):
  > "Writes to different keys: Free: 1,000 writes per day | Paid: Unlimited"
  > "Writes to same key: Free: 1 per second | Paid: 1 per second"
  Each order uses 2-3 writes to its own `order:<orderId>` key, suitable for low-to-moderate store volume on the Free plan.

- **Shopify client credentials grant (24h access tokens)** ([Access tokens](https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens), [Create apps using Dev Dashboard](https://shopify.dev/docs/apps/build/dev-dashboard/create-apps-using-dev-dashboard), [Client credentials grant](https://shopify.dev/docs/apps/build/authentication-authorization/client-credentials-grant)):
  > "Custom apps created in the Shopify admin don't use a grant. ... You can no longer create them. For your organization's stores, create an app in the Dev Dashboard and use the client credentials grant."
  > "Send these credentials in a POST request to your store's token endpoint. The response includes an access token. Tokens expire after 24 hours, so your code can request a new one when needed."
  > Endpoint & response (`https://${SHOP}.myshopify.com/admin/oauth/access_token`, `POST`, `application/x-www-form-urlencoded` with `grant_type: 'client_credentials'`, `client_id`, `client_secret`):
  > `"access_token": "f85632530bf277ec9ac6f649fc327f17", "scope": "read_products", "expires_in": 86399`
  > `expires_in`: "Seconds until expiration. Always 86399 (24 hours)."
  The Worker caches the token in isolate memory and Workers KV (`shopify:token`) with TTL `expires_in - 300` seconds (writing KV only when fetching a new token, ~1–2 writes/day). On Admin `401`, it invalidates both caches, fetches a fresh token, and retries once.

- **Shopify webhook HMAC verification** ([HTTPS Webhook Delivery](https://shopify.dev/docs/apps/build/webhooks/subscribe/https)):
  > "For classic webhooks, each HTTPS delivery includes a base64-encoded HMAC signature in the X-Shopify-Hmac-Sha256 header. Shopify generates the signature using your app's client secret and the raw request body. Verify it before processing the payload."
  `SHOPIFY_CLIENT_SECRET` is used for both webhook HMAC verification and the client credentials token exchange.

- **Shopify webhook timeout and retries** ([HTTPS Webhook Delivery](https://shopify.dev/docs/apps/build/webhooks/subscribe/https)):
  > "Any status code outside the 200 range, including 3XX codes, is treated as an error. Shopify has a one-second connection timeout and a five-second timeout for the entire request."
  > "If Shopify receives no response or an error, it retries 8 times over the next 4 hours. After 8 consecutive failures, the subscription is automatically deleted if it was configured using the Admin API."
  > "For classic webhooks, retries keep the same X-Shopify-Webhook-Id, even when their HTTP signatures change."
  Shipping retries are capped at 3 attempts with short backoff (< 2s total) so the Worker responds within Shopify's 5-second request timeout.

## Guarantees & Not Guaranteed

**Guarantees:**
- Unauthenticated or tampered requests are rejected with `401` before any KV or external API call.
- An order that already reached `shipping_requested` or `synced` in KV will not trigger a second call to the shipping API on webhook retries.
- Every processed order ends up either tagged `shipping-synced` (with `providerRef`) or `shipping-sync-failed` (with error details) in Shopify, rather than failing silently.

**Not Guaranteed:**
- **Extended Worker or Shopify outage:** If the Worker is unreachable for longer than Shopify's 4-hour / 8-retry window, Shopify drops the webhook delivery; a periodic reconciliation job would be needed to catch missed orders.
- **KV eventual consistency / concurrency:** Workers KV is eventually consistent and limited to 1 write/second per key and 1,000 writes/day on the Free plan; simultaneous duplicate webhooks within milliseconds rely on the downstream `Idempotency-Key` header for deduplication.
- **Crash right after the shipping call:** the `shipping_requested` record is written after the shipping API answers. If the Worker stops between those two steps, the Shopify retry calls the shipping API again with the same `Idempotency-Key`, so a duplicate shipment is avoided only if the provider honors that key (the mock does).
- **Slow shipping APIs:** If the external shipping API consistently takes > 1s per attempt, 3 attempts plus Shopify Admin GraphQL may exceed Shopify's 5-second webhook timeout.

Author: [maiyozkyo](https://github.com/maiyozkyo)
