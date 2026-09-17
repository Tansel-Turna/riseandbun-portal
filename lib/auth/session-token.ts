import { createHmac, timingSafeEqual } from "node:crypto";
import type { TenantId } from "@/lib/tenants";

/**
 * Session token minting and verification.
 *
 * Deliberately free of the `server-only` marker: the Worker entrypoint has
 * to authenticate the WebSocket upgrade itself (that request never reaches
 * Next, so `proxy.ts` does not run for it), and the entrypoint is not a
 * Next server component. Nothing here reads a password — that stays in
 * `session.ts`, which keeps the marker.
 */

export const SESSION_COOKIE_NAME = "rb_session";
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

function getSecret(): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error("AUTH_SECRET must be set (>= 16 chars).");
  }
  return secret;
}

function sign(value: string): string {
  return createHmac("sha256", getSecret()).update(value).digest("hex");
}

/**
 * Session tokens are tenant-bound: the signed payload includes the tenant
 * id, so a cookie issued for /margate can never authenticate /soho (the
 * cookie is also path-scoped to the tenant prefix as a second layer).
 */
export function createSessionToken(tenant: TenantId): string {
  const issuedAt = Date.now().toString();
  return `${issuedAt}.${sign(`${tenant}:${issuedAt}`)}`;
}

export function verifySessionToken(
  tenant: TenantId,
  token: string | undefined | null,
): boolean {
  if (!token) return false;
  const [issuedAt, signature] = token.split(".");
  if (!issuedAt || !signature) return false;

  const a = Buffer.from(signature, "hex");
  const b = Buffer.from(sign(`${tenant}:${issuedAt}`), "hex");
  if (a.length !== b.length) return false;
  if (!timingSafeEqual(a, b)) return false;

  const issuedAtMs = Number.parseInt(issuedAt, 10);
  if (Number.isNaN(issuedAtMs)) return false;
  return (Date.now() - issuedAtMs) / 1000 < SESSION_MAX_AGE_SECONDS;
}
