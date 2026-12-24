import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        bindings: {
          APP_VERSION: "1.0.0",
          SHOPIFY_API_VERSION: "2026-10",
          SHOPIFY_SHOP_DOMAIN: "mistline-coffee-demo.myshopify.com",
          SHIPPING_API_URL: "https://shipping.example.test/shipments",
          SHOPIFY_CLIENT_ID: "test-shopify-client-id",
          SHOPIFY_CLIENT_SECRET: "test-shopify-secret",
          MOCK_SHIPPING: "0",
          MOCK_FAIL_RATE: "0",
        },
      },
    }),
  ],
});
