import { NextResponse } from "next/server";
import { getBoard } from "@/lib/realtime/board";
import { tenantFromRequest } from "@/lib/tenants";
import type { OrderStatus } from "@/lib/orders/types";

export const dynamic = "force-dynamic";

const VALID_STATUSES: readonly OrderStatus[] = [
  "pending",
  "in_progress",
  "ready",
  "completed",
];

function isOrderStatus(value: unknown): value is OrderStatus {
  return (
    typeof value === "string" &&
    (VALID_STATUSES as readonly string[]).includes(value)
  );
}

/**
 * Set an order's status. The Durable Object is authoritative: it persists to
 * its own storage and broadcasts to every connected tablet, so two tablets
 * can never disagree about what is ready.
 *
 * Auth is enforced upstream by `proxy.ts` — this path is not public.
 */
export async function POST(request: Request) {
  const tenant = tenantFromRequest(request);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "bad_json" }, { status: 400 });
  }

  const read = (key: string): unknown =>
    body && typeof body === "object" && key in body
      ? (body as Record<string, unknown>)[key]
      : undefined;

  const orderId = read("orderId");
  const status = read("status");
  const createdAt = read("createdAt");

  if (typeof orderId !== "string" || !orderId || !isOrderStatus(status)) {
    return NextResponse.json({ error: "invalid_payload" }, { status: 400 });
  }

  const entry = await getBoard(tenant).setStatus(
    tenant,
    orderId,
    status,
    typeof createdAt === "string" ? createdAt : undefined,
  );
  if (!entry) {
    return NextResponse.json({ error: "stale_order" }, { status: 409 });
  }

  return NextResponse.json(
    { ok: true, orderId, ...entry },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/** Clear all order statuses (manual reset). */
export async function DELETE(request: Request) {
  await getBoard(tenantFromRequest(request)).clearStatuses();
  return NextResponse.json(
    { ok: true },
    { headers: { "Cache-Control": "no-store" } },
  );
}
