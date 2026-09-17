import { getBoard } from "@/lib/realtime/board";
import { tenantFromRequest } from "@/lib/tenants";

export const dynamic = "force-dynamic";

/**
 * Hands the tablet's connection to the tenant's Durable Object, which
 * upgrades it to a WebSocket.
 *
 * This replaced SSE for one reason: the object accepts the socket through
 * the hibernation API, so it can be evicted from memory while the KDS
 * screens stay connected all day. An SSE response would pin it in memory
 * for as long as a tablet is open, and resident duration is what the free
 * tier bills.
 */
export async function GET(request: Request) {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Expected WebSocket upgrade", { status: 426 });
  }
  return getBoard(tenantFromRequest(request)).fetch(request);
}
