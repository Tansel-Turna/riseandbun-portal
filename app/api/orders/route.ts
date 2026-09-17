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

  return NextResponse.json(
    {
      orders: snapshot.orders,
      statuses: snapshot.statuses,
      stats: snapshot.stats,
      fetchedAt: snapshot.fetchedAt,
      cached: snapshot.ready,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
