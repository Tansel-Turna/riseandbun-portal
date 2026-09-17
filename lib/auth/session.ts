import "server-only";
import { timingSafeEqual } from "node:crypto";
import type { TenantId } from "@/lib/tenants";

export {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_SECONDS,
  createSessionToken,
  verifySessionToken,
} from "./session-token";

/** Per-tenant portal password: PORTAL_PASSWORD_<TENANT>, with the original
 *  shared PORTAL_PASSWORD kept as the margate fallback so existing deploys
 *  keep working until the new env vars are set. */
function getPortalPassword(tenant: TenantId): string | null {
  const specific = process.env[`PORTAL_PASSWORD_${tenant.toUpperCase()}`];
  if (specific) return specific;
  if (tenant === "margate") return process.env.PORTAL_PASSWORD ?? null;
  return null;
}

export function passwordsMatch(tenant: TenantId, input: string): boolean {
  const expected = getPortalPassword(tenant);
  if (!expected) return false;
  const a = Buffer.from(input);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
