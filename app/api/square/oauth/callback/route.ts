import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { exchangeCodeForToken } from "@/lib/square/oauth";
import { getBoard } from "@/lib/realtime/board";
import { publicUrl } from "@/lib/http/origin";
import { isTenantId, type TenantId } from "@/lib/tenants";

const STATE_COOKIE = "rb_oauth_state";

function failureRedirect(
  req: NextRequest,
  tenant: TenantId | null,
  reason: string,
): NextResponse {
  const url = publicUrl(req, tenant ? `/${tenant}` : "/");
  url.searchParams.set("square", "error");
  url.searchParams.set("reason", reason);
  return NextResponse.redirect(url);
}

export async function GET(request: NextRequest) {
  const url = request.nextUrl;
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const responseType = url.searchParams.get("response_type");
  const sellerError = url.searchParams.get("error");

  // The tenant travels inside `state` ("<tenant>.<random>") because Square
  // apps get a single shared redirect URL — see the oauth start route.
  const tenantPart = state?.split(".")[0];
  const tenant: TenantId | null = isTenantId(tenantPart) ? tenantPart : null;

  if (sellerError) {
    console.error(
      `[Square OAuth] ${tenant ?? "?"}: seller denied or returned an error: ${sellerError}`,
    );
    return failureRedirect(request, tenant, sellerError);
  }

  const expectedState = request.cookies.get(STATE_COOKIE)?.value;
  if (!state || !expectedState || state !== expectedState || !tenant) {
    console.error("[Square OAuth] invalid state parameter");
    return failureRedirect(request, tenant, "invalid_state");
  }
  if (responseType !== "code" || !code) {
    console.error(`[Square OAuth] ${tenant}: missing authorization code`);
    return failureRedirect(request, tenant, "missing_code");
  }

  try {
    const redirectUri = publicUrl(
      request,
      "/api/square/oauth/callback",
    ).toString();
    const tokenResponse = await exchangeCodeForToken(tenant, code, redirectUri);

    // The token belongs to the tenant's Durable Object — it is the only
    // thing that talks to Square, so it is the only thing that holds it.
    const board = getBoard(tenant);
    await board.setToken(tenant, {
      accessToken: tokenResponse.access_token,
      refreshToken: tokenResponse.refresh_token,
      expiresAt: tokenResponse.expires_at,
      merchantId: tokenResponse.merchant_id,
      obtainedAt: new Date().toISOString(),
    });

    const info = await board.connectionInfo(tenant);
    const merchant = info.merchant;
    const locations = info.locations;

    console.log(`\n========== Square Connected (${tenant}) ==========`);
    console.log(`Merchant ID:   ${tokenResponse.merchant_id}`);
    console.log(`Business name: ${merchant?.businessName ?? "(unknown)"}`);
    console.log(`Country:       ${merchant?.country ?? "—"}`);
    console.log(`Currency:      ${merchant?.currency ?? "—"}`);
    console.log(`Token expires: ${tokenResponse.expires_at}`);
    console.log(`Active locations (${locations.length}):`);
    for (const loc of locations) {
      console.log(`  - ${loc.id}  ${loc.name ?? ""}  [${loc.timezone ?? "—"}]`);
    }
    console.log("======================================\n");
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown_error";
    console.error(`[Square OAuth] ${tenant}: token exchange failed:`, message);
    return failureRedirect(request, tenant, "exchange_failed");
  }

  const successUrl = publicUrl(request, `/${tenant}`);
  successUrl.searchParams.set("square", "connected");
  const response = NextResponse.redirect(successUrl);
  response.cookies.set({
    name: STATE_COOKIE,
    value: "",
    path: "/",
    maxAge: 0,
  });
  return response;
}
