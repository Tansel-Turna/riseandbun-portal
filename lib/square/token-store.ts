import type { TenantId } from "@/lib/tenants";

export type SquareToken = {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  merchantId: string;
  scopes?: string[];
  obtainedAt: string;
};

/**
 * How the Square client reaches the tenant's OAuth token. The token lives in
 * the tenant's Durable Object (it used to be a file on the Coolify volume),
 * so the DO passes its own storage-backed implementation down into the
 * client rather than the client importing a module-level singleton — two
 * tenants can share a Worker isolate, a module-level cache could not.
 */
export type SquareTokenStore = {
  read: () => Promise<SquareToken | null>;
  write: (token: SquareToken) => Promise<void>;
};

const ALGO = "AES-GCM";

/**
 * Durable Object storage is already encrypted at rest, so this is defence in
 * depth rather than the primary control: it keeps the token out of plaintext
 * in any storage dump. Workers' `node:crypto` has no `createCipheriv`, so
 * this is the WebCrypto equivalent of the old AES-256-GCM file format.
 */
async function keyFrom(secret: string | undefined): Promise<CryptoKey> {
  if (!secret) {
    throw new Error("AUTH_SECRET is required to encrypt the Square token.");
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret),
  );
  return crypto.subtle.importKey("raw", digest, ALGO, false, [
    "encrypt",
    "decrypt",
  ]);
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function encryptToken(
  token: SquareToken,
  secret: string | undefined,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: ALGO, iv },
    await keyFrom(secret),
    new TextEncoder().encode(JSON.stringify(token)),
  );
  return `${toBase64(iv)}.${toBase64(new Uint8Array(encrypted))}`;
}

export async function decryptToken(
  payload: string,
  secret: string | undefined,
): Promise<SquareToken | null> {
  const [ivB64, dataB64] = payload.split(".");
  if (!ivB64 || !dataB64) return null;
  try {
    const decrypted = await crypto.subtle.decrypt(
      { name: ALGO, iv: fromBase64(ivB64) },
      await keyFrom(secret),
      fromBase64(dataB64),
    );
    return JSON.parse(new TextDecoder().decode(decrypted)) as SquareToken;
  } catch {
    // Wrong AUTH_SECRET or corrupt payload — treat as "not connected" so the
    // portal shows Connect to Square instead of a 500.
    return null;
  }
}

export function isTokenFresh(token: SquareToken, bufferSeconds = 300): boolean {
  return Date.now() + bufferSeconds * 1000 < new Date(token.expiresAt).getTime();
}

export type { TenantId };
