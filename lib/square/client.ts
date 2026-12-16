import { getOAuthConfig, refreshAccessToken } from "./oauth";
import {
  isTokenFresh,
  type SquareToken,
  type SquareTokenStore,
} from "./token-store";
import type { TenantId } from "@/lib/tenants";

export class SquareApiError extends Error {
  status: number;
  body: unknown;

  constructor(status: number, body: unknown, message?: string) {
    super(message ?? `Square API error (${status})`);
    this.name = "SquareApiError";
    this.status = status;
    this.body = body;
  }
}

export class SquareNotConnectedError extends Error {
  constructor() {
    super("Square is not connected. Use Connect to Square from the portal header.");
    this.name = "SquareNotConnectedError";
  }
}

/**
 * Refresh is serialized by the Durable Object itself — every call for a
 * tenant runs inside that tenant's single-threaded object, so the old
 * in-flight de-duplication map is no longer needed to stop concurrent
 * refreshes racing each other.
 */
async function ensureFreshToken(
  tenant: TenantId,
  tokens: SquareTokenStore,
): Promise<SquareToken> {
  const token = await tokens.read();
  if (!token) throw new SquareNotConnectedError();
  if (isTokenFresh(token)) return token;

  const refreshed = await refreshAccessToken(tenant, token.refreshToken);
  const next: SquareToken = {
    accessToken: refreshed.access_token,
    refreshToken: refreshed.refresh_token,
    expiresAt: refreshed.expires_at,
    merchantId: refreshed.merchant_id,
    scopes: token.scopes,
    obtainedAt: new Date().toISOString(),
  };
  await tokens.write(next);
  return next;
}

type SquareRequestInit = Omit<RequestInit, "body" | "headers"> & {
  body?: unknown;
  headers?: Record<string, string>;
};

export async function squareFetch<T>(
  tenant: TenantId,
  tokens: SquareTokenStore,
  path: string,
  init: SquareRequestInit = {},
): Promise<T> {
  const cfg = getOAuthConfig(tenant);
  const token = await ensureFreshToken(tenant, tokens);
  const { body, headers, ...rest } = init;

  // Bound the full read, but release the timer as soon as the body settles.
  // A pending timeout can keep a Durable Object invocation alive after a reply.
  const controller = rest.signal ? null : new AbortController();
  const timeout = controller && setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch(`${cfg.baseUrl}${path}`, {
      ...rest,
      signal: rest.signal ?? controller?.signal,
      headers: {
        Authorization: `Bearer ${token.accessToken}`,
        "Square-Version": cfg.apiVersion,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });

    const text = await response.text();
    const json: unknown = text ? JSON.parse(text) : {};

    if (!response.ok) {
      throw new SquareApiError(response.status, json);
    }

    return json as T;
  } finally {
    if (timeout !== null) clearTimeout(timeout);
  }
}
