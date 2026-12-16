// The generated worker only exists after a build, so this import cannot be
// resolved on a clean checkout — and @ts-expect-error would itself be
// flagged as unused once it can.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
import { default as handler } from "./.open-next/worker.js";
import { SESSION_COOKIE_NAME, verifySessionToken } from "@/lib/auth/session-token";
import { isTenantId, TENANT_IDS, type TenantId } from "@/lib/tenants";
import { populateProcessEnv } from "@/lib/cloudflare/process-env";

export { TenantBoard } from "@/lib/realtime/tenant-board";

const STREAM_PATH = "/api/orders/stream";

/** The London wall-clock hour right now, regardless of BST/GMT. */
function londonHour(): number {
  return Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      hour: "numeric",
      hour12: false,
    }).format(new Date()),
  );
}

function readCookie(request: Request, name: string): string | undefined {
  for (const part of request.headers.get("cookie")?.split(";") ?? []) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

/**
 * `/<tenant>/api/orders/stream` — the only route that never reaches Next.
 *
 * Next's route handlers cannot return a 101: the response is reconstructed
 * on the way out and the runtime rejects any status outside 200-599. So the
 * upgrade is matched here and handed straight to the tenant's Durable
 * Object, which means `proxy.ts` never runs for it and the session has to
 * be checked in this function instead.
 */
function streamTenant(url: URL): TenantId | null {
  const [, prefix, ...rest] = url.pathname.split("/");
  if (!isTenantId(prefix)) return null;
  return `/${rest.join("/")}` === STREAM_PATH ? prefix : null;
}

export default {
  async fetch(request: Request, env: CloudflareEnv, ctx: ExecutionContext) {
    // Runs before handler.fetch, which is what would normally populate it.
    populateProcessEnv(env);

    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const tenant = streamTenant(new URL(request.url));
      if (tenant) {
        const token = readCookie(request, SESSION_COOKIE_NAME);
        if (!verifySessionToken(tenant, token)) {
          return new Response("Unauthorized", { status: 401 });
        }
        return env.TENANT_BOARD.getByName(tenant).fetch(request);
      }
    }
    return handler.fetch(request, env, ctx);
  },

  /**
   * Close the daily stats. Each board expires orders and their statuses
   * together at the start of the next London calendar day.
   * The cron fires at 17:00 and 18:00 UTC; only one of them is 18:00 in
   * London, so the other is a no-op.
   */
  async scheduled(_event, env: CloudflareEnv) {
    populateProcessEnv(env);
    if (londonHour() !== 18) return;

    await Promise.all(
      TENANT_IDS.map((tenant) => env.TENANT_BOARD.getByName(tenant).resetDaily()),
    );
    console.log("[daily-reset] stats cleared (18:00 Europe/London)");
  },
} satisfies ExportedHandler<CloudflareEnv>;
