/**
 * Verify Shopify webhook HMAC-SHA256 signature on the raw request body
 * using constant-time byte comparison.
 */
export async function verifyShopifyHmac(
  rawBody: ArrayBuffer,
  hmacHeader: string | null,
  secret: string
): Promise<boolean> {
  if (!hmacHeader || !secret) {
    return false;
  }

  const providedBytes = decodeBase64(hmacHeader.trim());
  if (!providedBytes || providedBytes.length !== 32) {
    return false;
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign("HMAC", key, rawBody);
  const expectedBytes = new Uint8Array(signature);

  return constantTimeEqual(expectedBytes, providedBytes);
}

function decodeBase64(value: string): Uint8Array | null {
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}
