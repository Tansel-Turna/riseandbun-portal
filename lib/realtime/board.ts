import "server-only";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { TenantId } from "@/lib/tenants";
import type { TenantBoard } from "./tenant-board";

/**
 * The tenant's Durable Object stub. `getByName` is deterministic, so every
 * isolate handling a request for this tenant reaches the same object — the
 * guarantee the old single Node process provided implicitly.
 */
export function getBoard(tenant: TenantId): DurableObjectStub<TenantBoard> {
  return getCloudflareContext().env.TENANT_BOARD.getByName(tenant);
}
