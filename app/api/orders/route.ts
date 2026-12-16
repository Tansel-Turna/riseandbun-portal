import { NextResponse } from "next/server";
import { getBoard } from "@/lib/realtime/board";
import { tenantFromRequest } from "@/lib/tenants";

export const dynamic = "force-dynamic";

/**
 * First-paint snapshot. The live feed is the WebSocket; this exists so the
 * board is not blank while that connects, and as the fallback the client
 * polls if the socket drops.
 */
export async function GET(request: Request) {
  const tenant = tenantFromRequest(request);

  const snapshot = await getBoard(tenant).getSnapshot(tenant);
  if (snapshot.error && !snapshot.ready) {
    return NextResponse.json(
      { error: snapshot.error },
      {
        status: snapshot.error === "not_connected" ? 409 : 503,
        headers: { "Cache-Control": "no-store" },
      },
    );
  }

  return NextResponse.json(
    {
      day: snapshot.day,
      capturedAt: snapshot.capturedAt,
      orders: snapshot.orders,
      statuses: snapshot.statuses,
      stats: snapshot.stats,
      fetchedAt: snapshot.fetchedAt,
      cached: snapshot.ready,
      error: snapshot.error,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
