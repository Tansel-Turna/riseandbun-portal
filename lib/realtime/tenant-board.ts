import { DurableObject } from "cloudflare:workers";
import { getTodayOrders, type SquareOrder } from "@/lib/square/orders";
import { markFoodLineItems, orderHasNonFoodItem } from "@/lib/square/food-items";
import { SquareNotConnectedError } from "@/lib/square/client";
import { listActiveLocations } from "@/lib/square/orders";
import { getMerchantInfo } from "@/lib/square/merchant";
import { listCatalog, type CatalogObject } from "@/lib/square/catalog";
import {
  decryptToken,
  encryptToken,
  isTokenFresh,
  type SquareToken,
  type SquareTokenStore,
} from "@/lib/square/token-store";
import { LATE_MIN } from "@/lib/orders/metrics";
import { londonDay, londonMidnightIso } from "@/lib/orders/business-day";
import { populateProcessEnv } from "@/lib/cloudflare/process-env";
import type { OrderStatus, PublicStats, StatusEntry, StatusMap } from "@/lib/orders/types";
import { isTenantId, type TenantId } from "@/lib/tenants";

const LATE_MS = LATE_MIN * 60_000;

/** Square bumps `version` on any update, so this detects meaningful change. */
function orderFingerprint(order: SquareOrder): string {
  return [
    order.id,
    order.version ?? 0,
    order.updated_at ?? "",
    order.state ?? "",
    (order.line_items ?? []).length,
    (order.line_items ?? []).map((item) => item.is_food ? "1" : "0").join(""),
  ].join("|");
}

/**
 * One Durable Object per tenant. It replaces everything that used to be a
 * single-process singleton on the VPS:
 *
 *   globalThis event bus   → hibernatable WebSocket sessions
 *   setInterval poller     → storage alarm
 *   order-statuses-*.json  → `statuses` table
 *   stats-*.json           → `stats` table
 *   square-token-*.json    → `kv` table (still encrypted, see token-store)
 *   webhook SEEN_EVENT_IDS → `seen_events` table
 *
 * Every isolate that handles a request for a tenant talks to the *same*
 * instance of this object, which is the property the old architecture got
 * from "there is only one Node process" and which plain Workers cannot give.
 */

// Reconciliation only. Square webhooks are the real-time path and call
// refreshNow() directly; this alarm just catches anything they dropped.
// Keep it >= ~20s: a shorter period never lets the DO hibernate, and
// resident duration is what blows the free-tier GB-s budget.
const POLL_INTERVAL_MS = 30_000;
const MAX_CACHE_AGE_MS = 15_000;

const SEEN_EVENT_TTL_MS = 24 * 60 * 60 * 1000; // Square retries for 24h

export type OrderEvent =
  | {
      type: "snapshot";
      day: string;
      capturedAt: string;
      orders: SquareOrder[];
      statuses: StatusMap;
      stats: PublicStats;
      at: string;
    }
  | { type: "upsert"; order: SquareOrder; status?: StatusEntry; at: string }
  | { type: "remove"; orderId: string; at: string }
  | { type: "status"; orderId: string; status: OrderStatus; updatedAt: string }
  | { type: "status-reset"; at: string }
  | { type: "stats"; stats: PublicStats; at: string }
  | { type: "ping"; at: string };

export type BoardStatus = {
  ready: boolean;
  lastFetchedAt: string | null;
  lastError: string | null;
  size: number;
  subscribers: number;
};

type DailyStats = {
  date: string;
  servedIds: Record<string, true>;
  served: number;
  late: number;
  totalPrepMs: number;
};

export class TenantBoard extends DurableObject<CloudflareEnv> {
  private refreshTask: Promise<boolean> | null = null;
  private followUpQueued = false;
  private pendingEvents = new Map<string, Promise<boolean>>();
  private connectionGeneration = 0;

  constructor(ctx: DurableObjectState, env: CloudflareEnv) {
    super(ctx, env);

    populateProcessEnv(env);

    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS kv (
          k TEXT PRIMARY KEY,
          v TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS statuses (
          order_id   TEXT PRIMARY KEY,
          status     TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS seen_events (
          event_id TEXT PRIMARY KEY,
          seen_at  INTEGER NOT NULL
        );
        -- Every webhook prunes by seen_at. Without this index that DELETE
        -- scans the whole 24h table, and rows_read bills scanned rows: it
        -- blew the free tier's 5M/day on 2026-09-19.
        CREATE INDEX IF NOT EXISTS seen_events_seen_at ON seen_events (seen_at);
      `);
    });
  }

  // ---------------------------------------------------------------- kv

  private kvGet<T>(key: string): T | null {
    const row = this.ctx.storage.sql
      .exec<{ v: string }>("SELECT v FROM kv WHERE k = ?", key)
      .toArray()[0];
    return row ? (JSON.parse(row.v) as T) : null;
  }

  private kvPut(key: string, value: unknown): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      key,
      JSON.stringify(value),
    );
  }

  private kvDelete(key: string): void {
    this.ctx.storage.sql.exec("DELETE FROM kv WHERE k = ?", key);
  }

  /**
   * The object is addressed by `getByName(tenant)`, but it cannot read its
   * own name — and the alarm handler gets no arguments. So the first caller
   * records it and everything afterwards reads it back.
   */
  private tenantId(): TenantId {
    return this.kvGet<TenantId>("tenant") ?? "margate";
  }

  private rememberTenant(tenant: TenantId): void {
    if (this.kvGet<TenantId>("tenant") !== tenant) this.kvPut("tenant", tenant);
  }

  // Square returns paid tickets throughout the day. Keep the bar's completion
  // records for exactly that window, even when a search temporarily omits one.
  private ensureDay(): string {
    const today = londonDay();
    const stored = this.kvGet<string>("boardDay");
    if (stored === today) return today;

    // Preserve the existing day's board on the first deployment of this code.
    const midnight = londonMidnightIso();
    const fetchedAt = this.kvGet<string>("lastFetchedAt");
    this.kvPut("boardDay", today);
    this.ctx.storage.sql.exec("DELETE FROM statuses WHERE updated_at < ?", midnight);
    if (!stored && fetchedAt && Date.parse(fetchedAt) >= Date.parse(midnight)) {
      return today;
    }

    this.kvDelete("orders");
    this.kvDelete("lastFetchedAt");
    this.kvDelete("lastError");
    this.kvPut("ready", false);
    this.broadcast({
      type: "snapshot",
      day: today,
      capturedAt: new Date().toISOString(),
      orders: [],
      statuses: {},
      stats: TenantBoard.toPublicStats(this.dailyStats()),
      at: new Date().toISOString(),
    });
    return today;
  }

  private needsRefresh(): boolean {
    const last = Date.parse(this.kvGet<string>("lastFetchedAt") ?? "");
    return !this.kvGet<boolean>("ready") || !Number.isFinite(last) ||
      Date.now() - last >= MAX_CACHE_AGE_MS;
  }

  // ------------------------------------------------------------ statuses

  private statusMap(): StatusMap {
    const rows = this.ctx.storage.sql
      .exec<{ order_id: string; status: string; updated_at: string }>(
        "SELECT order_id, status, updated_at FROM statuses",
      )
      .toArray();
    const map: StatusMap = {};
    for (const r of rows) {
      map[r.order_id] = {
        status: r.status as OrderStatus,
        updatedAt: r.updated_at,
      };
    }
    return map;
  }

  // --------------------------------------------------------------- stats

  private static emptyStats(): DailyStats {
    return {
      date: londonDay(),
      servedIds: {},
      served: 0,
      late: 0,
      totalPrepMs: 0,
    };
  }

  /** Reads today's counters, rolling over automatically at the London midnight. */
  private dailyStats(): DailyStats {
    const stored = this.kvGet<DailyStats>("stats");
    if (!stored || stored.date !== londonDay()) {
      const fresh = TenantBoard.emptyStats();
      this.kvPut("stats", fresh);
      return fresh;
    }
    return stored;
  }

  private static toPublicStats(s: DailyStats): PublicStats {
    return {
      served: s.served,
      late: s.late,
      onTimePct:
        s.served > 0 ? Math.round(((s.served - s.late) / s.served) * 100) : null,
      avgPrepMs: s.served > 0 ? Math.round(s.totalPrepMs / s.served) : null,
    };
  }

  // ----------------------------------------------------------- websocket

  /**
   * Hibernatable WebSocket upgrade. `acceptWebSocket` (rather than `server.accept()`)
   * lets the runtime evict this object while tablets stay connected — which
   * is the whole reason the KDS fits in the free tier, since resident
   * duration is billed and a KDS screen is open all day.
   */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const tenant = new URL(request.url).pathname.split("/")[1];
    if (isTenantId(tenant)) this.rememberTenant(tenant);
    const day = this.ensureDay();
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);

    const snapshot = this.kvGet<SquareOrder[]>("orders") ?? [];
    const ready = this.kvGet<boolean>("ready") ?? false;

    if (ready) {
      server.send(
        JSON.stringify({
          type: "snapshot",
          day,
          capturedAt: new Date().toISOString(),
          orders: snapshot,
          statuses: this.statusMap(),
          stats: TenantBoard.toPublicStats(this.dailyStats()),
          at: this.kvGet<string>("lastFetchedAt") ?? new Date().toISOString(),
        } satisfies OrderEvent),
      );
    }
    if (this.needsRefresh()) {
      // The first HTTP request and socket upgrade share this pull.
      void this.refreshNow();
    }

    await this.ensureAlarm();

    // A WebSocket cannot cross the RPC boundary — it is not serializable —
    // so the upgrade is returned from fetch() rather than an RPC method.
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Hibernation API: the runtime calls this after waking the object. */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message === "string" && message === "ping") {
      ws.send(JSON.stringify({ type: "ping", at: new Date().toISOString() }));
    }
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    // 1006 is an abnormal close; the client reconnects on its own.
    try {
      ws.close(code === 1006 ? 1000 : code);
    } catch {
      // already gone
    }
  }

  private broadcast(event: OrderEvent): void {
    const payload = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        // Socket died between the poll and the send; the close handler
        // cleans it up and the tablet reconnects.
      }
    }
  }

  // --------------------------------------------------------------- alarm

  private async ensureAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + POLL_INTERVAL_MS);
    }
  }

  async alarm(): Promise<void> {
    if (!this.ctx.getWebSockets().length) return;
    try {
      if (this.needsRefresh()) await this.refreshNow();
    } finally {
      // Keep reconciling only while something is watching. With no tablets
      // connected there is nobody to broadcast to, so let the object go
      // idle instead of burning the daily GB-s budget on an empty board.
      if (this.ctx.getWebSockets().length > 0) {
        await this.ctx.storage.setAlarm(Date.now() + POLL_INTERVAL_MS);
      }
    }
  }

  // ------------------------------------------------------- square gateway

  /**
   * This object is the only thing that talks to Square, because it is the
   * only thing that holds the tenant's OAuth token. Routes reach Square
   * through the RPC methods below rather than importing the client.
   */
  private tokens(): SquareTokenStore {
    return {
      read: async () => {
        const stored = this.kvGet<string>("squareToken");
        return stored ? decryptToken(stored, this.env.AUTH_SECRET) : null;
      },
      write: async (token) => {
        this.kvPut("squareToken", await encryptToken(token, this.env.AUTH_SECRET));
      },
    };
  }

  async setToken(tenant: TenantId, token: SquareToken): Promise<void> {
    this.kvPut("tenant", tenant);
    this.kvPut("squareToken", await encryptToken(token, this.env.AUTH_SECRET));
    this.connectionGeneration++;
    this.kvDelete("lastFetchedAt");
  }

  async clearToken(): Promise<void> {
    this.connectionGeneration++;
    this.kvDelete("squareToken");
    this.kvDelete("orders");
    this.kvDelete("lastFetchedAt");
    this.kvPut("ready", false);
  }

  async tokenStatus(): Promise<{
    connected: boolean;
    fresh: boolean;
    merchantId: string | null;
    expiresAt: string | null;
  }> {
    const token = await this.tokens().read();
    if (!token) {
      return { connected: false, fresh: false, merchantId: null, expiresAt: null };
    }
    return {
      connected: true,
      fresh: isTokenFresh(token),
      merchantId: token.merchantId,
      expiresAt: token.expiresAt,
    };
  }

  // -------------------------------------------------------------- refresh

  // HTTP, socket and alarm reads share a pull. A webhook arriving mid-search
  // needs a NEW search (the current one already chose its end time). Collapse
  // the entire burst into one trailing pull, without delaying the first one.
  private refreshNow(fromWebhook = false): Promise<boolean> {
    const previous = this.refreshTask;
    if (previous && (!fromWebhook || this.followUpQueued)) return previous;
    this.followUpQueued = Boolean(previous);
    const run = async () => {
      if (previous) await previous;
      this.followUpQueued = false;
      return this.pullOrders();
    };
    const task = run().finally(() => {
      if (this.refreshTask === task) this.refreshTask = null;
    });
    this.refreshTask = task;
    return task;
  }

  private async pullOrders(): Promise<boolean> {
    const day = this.ensureDay();
    const generation = this.connectionGeneration;
    const id = this.tenantId();

    try {
      const orders = await getTodayOrders(id, this.tokens());
      const marked = await markFoodLineItems(id, orders, this.tokens());
      if (generation !== this.connectionGeneration || day !== this.ensureDay()) {
        return false;
      }
      const midnight = Date.parse(londonMidnightIso());
      const fresh = marked.filter((order) =>
        (!order.created_at || Date.parse(order.created_at) >= midnight) &&
        orderHasNonFoodItem(order),
      );

      const previous = this.kvGet<SquareOrder[]>("orders") ?? [];
      const prevFingerprints = new Map(
        previous.map((o) => [o.id, orderFingerprint(o)] as const),
      );

      const seen = new Set<string>();
      const upserts: SquareOrder[] = [];
      for (const order of fresh) {
        seen.add(order.id);
        if (prevFingerprints.get(order.id) !== orderFingerprint(order)) {
          upserts.push(order);
        }
      }
      const removed = previous.map((o) => o.id).filter((id) => !seen.has(id));

      const at = new Date().toISOString();
      const wasReady = this.kvGet<boolean>("ready") ?? false;

      // Persist before broadcasting: if the object is evicted mid-flight the
      // next subscriber must still see the orders the tablets were shown.
      if (!wasReady || upserts.length || removed.length) this.kvPut("orders", fresh);
      this.kvPut("lastFetchedAt", at);
      if (!wasReady) this.kvPut("ready", true);
      if (this.kvGet("lastError")) this.kvDelete("lastError");

      if (!wasReady) {
        this.broadcast({
          type: "snapshot",
          day,
          capturedAt: at,
          orders: fresh,
          statuses: this.statusMap(),
          stats: TenantBoard.toPublicStats(this.dailyStats()),
          at,
        });
      } else {
        for (const order of upserts) {
          // A temporarily omitted ticket may already have been served. Deliver
          // that fact with the card, before a tablet can render it as pending.
          const status = this.ctx.storage.sql
            .exec<StatusEntry>(
              "SELECT status, updated_at AS updatedAt FROM statuses WHERE order_id = ?",
              order.id,
            ).toArray()[0];
          this.broadcast({ type: "upsert", order, status, at });
        }
        for (const id of removed) this.broadcast({ type: "remove", orderId: id, at });
      }
      return true;
    } catch (error) {
      if (generation !== this.connectionGeneration || day !== londonDay()) return false;
      const message =
        error instanceof Error ? error.message : "Unknown refresh error";
      this.kvPut("lastError", message);
      if (!(error instanceof SquareNotConnectedError)) {
        console.error(`[tenant-board] ${this.tenantId()} refresh failed:`, message);
      }
      return false;
    }
  }

  // ------------------------------------------------------------ mutations

  async setStatus(
    tenant: TenantId,
    orderId: string,
    status: OrderStatus,
    createdAt?: string,
  ): Promise<StatusEntry | null> {
    this.rememberTenant(tenant);
    const day = this.ensureDay();
    if (createdAt && (
      !Number.isFinite(Date.parse(createdAt)) || londonDay(new Date(createdAt)) !== day
    )) return null;
    const updatedAt = new Date().toISOString();

    this.ctx.storage.sql.exec(
      `INSERT INTO statuses (order_id, status, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(order_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
      orderId,
      status,
      updatedAt,
    );
    this.broadcast({ type: "status", orderId, status, updatedAt });

    // First time an order reaches "ready" the drink left the bar — count it
    // for the daily throughput stats. Idempotent via servedIds so an
    // undo → re-ready never double-counts.
    if (status === "ready") {
      const created =
        createdAt ??
        (this.kvGet<SquareOrder[]>("orders") ?? []).find((o) => o.id === orderId)
          ?.created_at;
      if (created) {
        this.recordServed(orderId, Date.now() - new Date(created).getTime());
      }
    }

    return { status, updatedAt };
  }

  private recordServed(orderId: string, prepMs: number): void {
    const stats = this.dailyStats();
    if (stats.servedIds[orderId]) return;

    stats.servedIds[orderId] = true;
    stats.served += 1;
    stats.totalPrepMs += Math.max(0, prepMs);
    if (prepMs > LATE_MS) stats.late += 1;

    this.kvPut("stats", stats);
    this.broadcast({
      type: "stats",
      stats: TenantBoard.toPublicStats(stats),
      at: new Date().toISOString(),
    });
  }

  async clearStatuses(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM statuses");
    this.broadcast({ type: "status-reset", at: new Date().toISOString() });
  }

  /** Close the stats at 18:00. Tickets stay completed through London midnight. */
  async resetDaily(): Promise<void> {
    this.ensureDay();
    const fresh = TenantBoard.emptyStats();
    this.kvPut("stats", fresh);

    const at = new Date().toISOString();
    this.broadcast({ type: "stats", stats: TenantBoard.toPublicStats(fresh), at });
  }

  // ------------------------------------------------------------- webhooks

  /**
   * The Square subscription is app-level, so every tenant's object is offered
   * every event. Only the one holding that merchant's token dedupes and
   * refreshes; the others stop after a single token read. An event without
   * a merchant_id, or a token saved without one, falls back to refreshing.
   */
  async handleWebhookEvent(
    tenant: TenantId,
    eventId: string | undefined,
    merchantId: string | undefined,
  ): Promise<{ owned: boolean; fresh: boolean; failed?: boolean }> {
    const token = await this.tokens().read();
    // Not connected: a refresh could only fail.
    if (!token) return { owned: false, fresh: false };
    if (merchantId && token.merchantId && token.merchantId !== merchantId) {
      return { owned: false, fresh: false };
    }

    this.rememberTenant(tenant);
    if (eventId) {
      const pending = this.pendingEvents.get(eventId);
      if (pending) return { owned: true, fresh: false, failed: !(await pending) };
      if (this.webhookSeen(eventId)) return { owned: true, fresh: false };
    }

    const task = this.refreshNow(true);
    if (eventId) this.pendingEvents.set(eventId, task);
    try {
      if (!(await task)) return { owned: true, fresh: true, failed: true };
      if (eventId) {
        this.ctx.storage.sql.exec(
          "INSERT INTO seen_events (event_id, seen_at) VALUES (?, ?)",
          eventId,
          Date.now(),
        );
      }
      return { owned: true, fresh: true };
    } finally {
      if (eventId) this.pendingEvents.delete(eventId);
    }
  }

  /**
   * Square retries a failed delivery for 24 hours reusing the original
   * event_id, so dedupe has to outlive an eviction — hence a table rather
   * than the in-memory Set this replaces.
   */
  private webhookSeen(eventId: string): boolean {
    const cutoff = Date.now() - SEEN_EVENT_TTL_MS;
    this.ctx.storage.sql.exec("DELETE FROM seen_events WHERE seen_at < ?", cutoff);

    return this.ctx.storage.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM seen_events WHERE event_id = ?",
        eventId,
      )
      .one().n > 0;
  }

  // --------------------------------------------------------------- reads

  async getSnapshot(tenant: TenantId): Promise<{
    day: string;
    capturedAt: string;
    orders: SquareOrder[];
    statuses: StatusMap;
    stats: PublicStats;
    fetchedAt: string | null;
    ready: boolean;
    error?: "not_connected" | "refresh_failed";
  }> {
    this.rememberTenant(tenant);
    this.ensureDay();
    if (this.needsRefresh()) await this.refreshNow();
    const day = this.ensureDay();
    const ready = this.kvGet<boolean>("ready") ?? false;
    const failed = !ready || Boolean(this.kvGet("lastError"));
    return {
      day,
      capturedAt: new Date().toISOString(),
      orders: this.kvGet<SquareOrder[]>("orders") ?? [],
      statuses: this.statusMap(),
      stats: TenantBoard.toPublicStats(this.dailyStats()),
      fetchedAt: this.kvGet<string>("lastFetchedAt"),
      ready,
      error: !failed ? undefined : this.kvGet("squareToken") ? "refresh_failed" : "not_connected",
    };
  }

  /** Square connection panel in the portal header. */
  async connectionInfo(tenant: TenantId): Promise<{
    connected: boolean;
    fresh: boolean;
    merchant: { id: string; businessName?: string; country?: string; currency?: string } | null;
    locations: { id: string; name?: string; timezone?: string }[];
    expiresAt: string | null;
  }> {
    this.rememberTenant(tenant);
    const token = await this.tokens().read();
    if (!token) {
      return { connected: false, fresh: false, merchant: null, locations: [], expiresAt: null };
    }

    const [merchant, locations] = await Promise.all([
      getMerchantInfo(tenant, this.tokens()),
      listActiveLocations(tenant, this.tokens()),
    ]);

    return {
      connected: true,
      fresh: isTokenFresh(token),
      merchant: merchant
        ? {
            id: merchant.id,
            businessName: merchant.business_name,
            country: merchant.country,
            currency: merchant.currency,
          }
        : null,
      locations: locations.map((l) => ({ id: l.id, name: l.name, timezone: l.timezone })),
      expiresAt: token.expiresAt,
    };
  }

  /** Backs the dev-only catalog dump endpoint. */
  async listCatalogRaw(tenant: TenantId, types: string[]): Promise<CatalogObject[]> {
    this.kvPut("tenant", tenant);
    return listCatalog(tenant, this.tokens(), types);
  }

  async getBoardStatus(): Promise<BoardStatus> {
    return {
      ready: this.kvGet<boolean>("ready") ?? false,
      lastFetchedAt: this.kvGet<string>("lastFetchedAt"),
      lastError: this.kvGet<string>("lastError"),
      size: (this.kvGet<SquareOrder[]>("orders") ?? []).length,
      subscribers: this.ctx.getWebSockets().length,
    };
  }
}
