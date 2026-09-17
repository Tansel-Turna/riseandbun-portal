import { NextResponse } from "next/server";
import { getBoard } from "@/lib/realtime/board";
import { SquareApiError } from "@/lib/square/client";
import { tenantFromRequest } from "@/lib/tenants";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const tenant = tenantFromRequest(request);

  try {
    const info = await getBoard(tenant).connectionInfo(tenant);
    if (!info.connected) {
      return NextResponse.json(
        { connected: false, reason: "not_connected" },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json(info, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    const status = err instanceof SquareApiError ? err.status : 500;
    const message = err instanceof Error ? err.message : "unknown_error";
    return NextResponse.json(
      { connected: false, reason: "api_error", status, message },
      { status: 502, headers: { "Cache-Control": "no-store" } },
    );
  }
}
