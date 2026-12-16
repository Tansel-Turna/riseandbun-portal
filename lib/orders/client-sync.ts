import { tenantBase } from "@/lib/tenant-client";
import type { SquareOrder } from "@/lib/square/orders";
import { londonDay } from "./business-day";
import { applyStats } from "./client-stats-store";
import {
  applyStatusEvent,
  applyStatusReset,
  applyStatusSnapshot,
  onStatusWrite,
} from "./status-store";
import type { PublicStats, StatusEntry, StatusMap } from "./types";

type Snapshot = {
  orders: SquareOrder[];
  statuses: StatusMap;
  stats: PublicStats;
  day?: string;
  capturedAt?: string;
  error?: string;
};

type StreamEvent =
  | ({ type: "snapshot"; at: string } & Snapshot)
  | { type: "upsert"; order: SquareOrder; status?: StatusEntry; at: string }
  | { type: "remove"; orderId: string; at: string }
  | ({ type: "status"; orderId: string } & StatusEntry)
  | { type: "status-reset"; at: string }
  | { type: "stats"; stats: PublicStats; at: string }
  | { type: "ping"; at: string };

type Reconciliation = {
  controller: AbortController;
  orders: Set<string>;
  statuses: Set<string>;
  stats: boolean;
};

export const initialState = {
  orders: [] as SquareOrder[],
  fetchedAt: null as string | null,
  loading: true,
  error: null as string | null,
  notConnected: false,
  live: false,
};

export type OrderState = typeof initialState;

const TIMEOUT_MS = 10_000;
const RECONCILE_MS = 30_000;
const PING_AFTER_MS = 20_000;
const RECONNECT_MS = 3_000;

export function startOrderSync(publish: (state: OrderState) => void) {
  const path = `${tenantBase()}/api/orders`;
  const url = new URL(`${path}/stream`, window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  let state = initialState;
  let stopped = false;
  let day = londonDay(new Date(Date.now()));
  let revision = 0;
  let request: Reconciliation | null = null;
  let lastFetch = 0;
  let lastDropFetch = -Infinity;
  let socket: WebSocket | null = null;
  let retry: number | null = null;
  let lastMessage = 0;
  let pingSent = false;

  function update(patch: Partial<OrderState>) {
    state = { ...state, ...patch };
    publish(state);
  }

  function rollover() {
    const today = londonDay(new Date(Date.now()));
    if (day === today) return false;
    day = today;
    revision++;
    update({ ...initialState, live: state.live });
    applyStatusReset();
    applyStats(undefined);
    return true;
  }

  function older(at: string | null) {
    return state.fetchedAt !== null && (!at || at < state.fetchedAt);
  }

  function snapshot(data: Snapshot, at: string | null, changes?: Reconciliation) {
    if (older(at) || (data.day && data.day !== day)) return;
    if (at && londonDay(new Date(at)) !== day) return;
    if (!Array.isArray(data.orders) || !data.statuses) throw new Error("Invalid snapshot");

    // Never expose a previously completed ticket without its matching status.
    applyStatusSnapshot(data.statuses, data.capturedAt ?? at, changes?.statuses);
    if (!changes?.stats) applyStats(data.stats);
    update({
      orders: data.orders,
      fetchedAt: at,
      loading: false,
      error: data.error ? "Order sync interrupted. Retrying automatically." : null,
      notConnected: false,
    });
  }

  async function refresh() {
    if (stopped) return;
    rollover();
    lastFetch = Date.now();
    request?.controller.abort();
    const controller = new AbortController();
    const current: Reconciliation = {
      controller, orders: new Set(), statuses: new Set(), stats: false,
    };
    request = current;
    // A full snapshot or reset supersedes this GET. Individual updates are
    // merged below so a busy stream cannot starve full reconciliation.
    const started = revision;
    const baseline = state.fetchedAt;
    const stale = () => stopped || request !== current || started !== revision;
    const timeout = window.setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(path, { cache: "no-store", signal: controller.signal });
      if (stale()) return;
      if (res.status === 401) {
        window.location.reload();
        return;
      }
      if (res.status === 409) {
        update({ ...initialState, loading: false, notConnected: true });
        return;
      }
      if (!res.ok) throw new Error("Sync failed");
      const data: Snapshot & { fetchedAt: string | null } = await res.json();
      if (stale() || rollover()) return;
      if (baseline && (!data.fetchedAt || data.fetchedAt < baseline)) return;
      const latest = state.fetchedAt;
      if (current.orders.size && latest && data.fetchedAt && data.fetchedAt <= latest) {
        if (londonDay(new Date(data.fetchedAt)) !== day) return;
        const orders = [
          ...data.orders.filter((o) => !current.orders.has(o.id)),
          ...state.orders.filter((o) => current.orders.has(o.id)),
        ];
        snapshot({ ...data, orders }, latest, current);
      } else {
        snapshot(data, data.fetchedAt, current);
      }
    } catch {
      if (!stale()) {
        update({ loading: false, error: "Order sync interrupted. Retrying automatically." });
      }
    } finally {
      window.clearTimeout(timeout);
      if (request === current) request = null;
    }
  }

  function receive(event: StreamEvent) {
    if (event.type === "ping") return;
    rollover();
    // A sleeping tablet may deliver queued events well after midnight.
    const timestamp = event.type === "status" ? event.updatedAt : event.at;
    if (londonDay(new Date(timestamp)) !== day) return;
    switch (event.type) {
      case "status":
        request?.statuses.add(event.orderId);
        applyStatusEvent(event.orderId, event.status, event.updatedAt);
        return;
      case "status-reset":
        revision++;
        applyStatusReset();
        return;
      case "stats":
        if (request) request.stats = true;
        applyStats(event.stats);
        return;
      case "snapshot":
        revision++;
        snapshot(event, event.at);
        return;
      case "remove":
      case "upsert": {
        if (older(event.at)) return;
        const id = event.type === "remove" ? event.orderId : event.order.id;
        request?.orders.add(id);
        const orders = state.orders.filter((order) => order.id !== id);
        if (event.type === "upsert") {
          if (event.status) {
            request?.statuses.add(id);
            applyStatusEvent(id, event.status.status, event.status.updatedAt);
          }
          orders.push(event.order);
        }
        update({ orders, fetchedAt: event.at, loading: false, error: null, notConnected: false });
      }
    }
  }

  function disconnect() {
    if (retry !== null) window.clearTimeout(retry);
    retry = null;
    const previous = socket;
    socket = null;
    // A close notification may have arrived between the error and cleanup.
    // Reconnecting must not depend on being able to close the old transport.
    if (previous && previous.readyState < WebSocket.CLOSING) previous.close();
  }

  function dropped() {
    disconnect();
    update({ live: false });
    if (!request && Date.now() - lastDropFetch >= TIMEOUT_MS) {
      lastDropFetch = Date.now();
      void refresh();
    }
    retry = window.setTimeout(connect, RECONNECT_MS);
  }

  function connect() {
    if (stopped || socket) return;
    lastMessage = Date.now();
    pingSent = false;
    try {
      const ws = new WebSocket(url);
      socket = ws;
      ws.onopen = () => {
        if (socket !== ws) return;
        lastMessage = Date.now();
        update({ live: true });
      };
      ws.onmessage = (message) => {
        if (socket !== ws) return;
        lastMessage = Date.now();
        pingSent = false;
        try {
          receive(JSON.parse(message.data) as StreamEvent);
        } catch {
          if (!request) void refresh();
        }
      };
      ws.onerror = ws.onclose = () => {
        if (socket === ws) dropped();
      };
    } catch {
      dropped();
    }
  }

  function resume() {
    if (document.visibilityState === "hidden") return;
    disconnect();
    update({ live: false });
    void refresh();
    connect();
  }

  function pageShown(event: PageTransitionEvent) {
    if (event.persisted) resume();
  }

  // Detect silent sockets after iPad sleep, and repair missed deltas even if
  // other messages are still arriving. No Square call per heartbeat.
  const watchdog = window.setInterval(() => {
    const now = Date.now();
    const period = state.live && !state.error ? RECONCILE_MS : TIMEOUT_MS;
    if (rollover() || (!request && now - lastFetch >= period)) {
      void refresh();
    }
    if (!socket) return;
    const idle = now - lastMessage;
    if (idle >= (state.live ? PING_AFTER_MS + TIMEOUT_MS : TIMEOUT_MS)) {
      dropped();
    } else if (state.live && idle >= PING_AFTER_MS && !pingSent) {
      pingSent = true;
      try {
        socket.send("ping");
      } catch {
        dropped();
      }
    }
  }, 5_000);

  const unsubscribe = onStatusWrite((id, failed) => {
    request?.statuses.add(id);
    if (failed && !request) void refresh();
  });
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("online", resume);
  window.addEventListener("pageshow", pageShown);
  void refresh();
  connect();

  function stop() {
    stopped = true;
    unsubscribe();
    document.removeEventListener("visibilitychange", resume);
    window.removeEventListener("online", resume);
    window.removeEventListener("pageshow", pageShown);
    window.clearInterval(watchdog);
    request?.controller.abort();
    disconnect();
  }

  return { refresh, stop };
}
