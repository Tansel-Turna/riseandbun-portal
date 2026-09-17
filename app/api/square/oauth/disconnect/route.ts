import { NextResponse } from "next/server";
import { getBoard } from "@/lib/realtime/board";
import { tenantFromRequest } from "@/lib/tenants";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  await getBoard(tenantFromRequest(request)).clearToken();
  return NextResponse.json({ ok: true });
}
