import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "node:crypto";
import { getBoard } from "@/lib/realtime/board";
import { TENANT_IDS } from "@/lib/tenants";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Square webhook receiver.
 *
 * Square POSTs JSON when subscribed events fire. We verify the
 * `x-square-hmacsha256-signature` header by HMAC-signing the
 * notification URL + raw body with the webhook signature key
 * (set in Square Dashboard → Webhooks → Subscriptions).
 *
 * On a verified `order.*` or `payment.*` event we kick the
 * server-side cache to refresh now and send changes over WebSocket.
 *
 * Square retries failed deliveries for up to 24 hours, so we
 * dedupe by `event_id` to avoid double-processing.
 *
 * Required env:
 *   SQUARE_WEBHOOK_SIGNATURE_KEY  — copy from Square Dashboard
 *   SQUARE_WEBHOOK_URL            — exact public URL Square calls
 *                                    (must match what's registered)
 *
 * Reference: https://developer.squareup.com/docs/webhooks/step3validate
 */

const RELEVANT_PREFIXES = ["order.", "payment."];

function verifySignature(
  rawBody: string,
  signatureHeader: string | null,
  notificationUrl: string,
  signatureKey: string,
): boolean {
  if (!signatureHeader) return false;
  const hmac = createHmac("sha256", signatureKey);
  hmac.update(notificationUrl + rawBody);
  const expected = hmac.digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

type SquareEventPayload = {
  type?: string;
  event_id?: string;
  merchant_id?: string;
  created_at?: string;
};

export async function POST(request: Request) {
  const signatureKey = process.env.SQUARE_WEBHOOK_SIGNATURE_KEY;
  const notificationUrl = process.env.SQUARE_WEBHOOK_URL;

  if (!signatureKey || !notificationUrl) {
     
    console.warn(
      "[webhooks/square] missing SQUARE_WEBHOOK_SIGNATURE_KEY or SQUARE_WEBHOOK_URL",
    );
    return NextResponse.json({ error: "not_configured" }, { status: 500 });
  }

  const rawBody = await request.text();
  const signatureHeader = request.headers.get("x-square-hmacsha256-signature");

  const ok = verifySignature(
    rawBody,
    signatureHeader,
    notificationUrl,
    signatureKey,
  );
  if (!ok) {
    // Square docs prescribe 403 Forbidden for invalid signatures.
    return NextResponse.json({ error: "invalid_signature" }, { status: 403 });
  }

  let payload: SquareEventPayload = {};
  try {
    payload = JSON.parse(rawBody) as SquareEventPayload;
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  const retryNumber = request.headers.get("square-retry-number");
  const retryReason = request.headers.get("square-retry-reason");
  if (retryNumber) {
     
    console.warn(
      `[webhooks/square] retry #${retryNumber} (${retryReason ?? "unknown"}) for event ${payload.event_id ?? "?"}`,
    );
  }

  const type = payload.type ?? "";
  const isRelevant = RELEVANT_PREFIXES.some((p) => type.startsWith(p));
  if (!isRelevant) {
    return NextResponse.json({ ok: true, handled: false, duplicate: false });
  }

  // The subscription is app-level, not merchant-level, so each tenant's
  // Durable Object checks whether `merchant_id` is its own; only the owner
  // dedupes and refreshes. Idempotency lives there too — Square redelivers
  // the same event_id for up to 24 hours, and a Worker isolate is not
  // guaranteed to be the one that saw the first delivery. This is the
  // real-time path: the DO broadcasts the diff within milliseconds.
  const results = await Promise.all(
    TENANT_IDS.map((tenant) =>
      getBoard(tenant).handleWebhookEvent(
        tenant,
        payload.event_id,
        payload.merchant_id,
      ),
    ),
  );
  const owners = results.filter((r) => r.owned);
  // A failed search must remain eligible for Square redelivery.
  if (owners.some((r) => r.failed)) {
    return NextResponse.json({ error: "refresh_failed" }, { status: 503 });
  }

  return NextResponse.json({
    ok: true,
    handled: owners.length > 0,
    duplicate: owners.length > 0 && owners.every((r) => !r.fresh),
  });
}
