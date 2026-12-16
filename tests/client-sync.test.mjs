import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPortalModule } from "./load-portal.mjs";

const now = "2026-12-15T15:57:00.000Z";
const old = { id: "previous", created_at: "2026-12-15T15:00:00.000Z" };
const fresh = { id: "new", created_at: now };
const done = { status: "completed", updatedAt: "2026-12-15T15:03:00.000Z" };
const stats = { served: 1, late: 0, onTimePct: 100, avgPrepMs: 180000 };
const initial = {
  orders: [old],
  statuses: { [old.id]: done },
  stats,
  fetchedAt: "2026-12-15T15:56:58.000Z",
  day: "2026-12-15",
  cached: true,
};
const snapshot = {
  type: "snapshot",
  orders: initial.orders,
  statuses: initial.statuses,
  stats,
  at: initial.fetchedAt,
  day: initial.day,
};

const flush = () => new Promise((resolve) => setImmediate(resolve));

// The transport deliberately permits late completions, even after abort/close.
async function tablet(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.parse(now) });
  const sockets = [];
  const requests = [];
  const browser = Object.assign(new EventTarget(), {
    location: new URL("https://board.invalid/soho/board"),
    setTimeout, clearTimeout, setInterval, clearInterval,
  });
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  class Socket {
    static OPEN = 1;
    static CLOSING = 2;
    readyState = 0;
    sent = [];
    constructor(url) {
      this.url = String(url);
      sockets.push(this);
    }
    open() {
      this.readyState = Socket.OPEN;
      this.onopen?.();
    }
    send(data) { this.sent.push(data); }
    message(event) { this.onmessage?.({ data: JSON.stringify(event) }); }
    close() {
      if (this.readyState === 3) throw new Error("Already closed");
      this.readyState = 3;
    }
    drop() {
      // Transport close events can arrive more than once, even after reconnect.
      this.readyState = 3;
      this.onclose?.();
    }
  }
  const previous = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
  const fetch = (url, options = {}) => new Promise((resolve) => {
    requests.push({
      url,
      body: options.body && JSON.parse(options.body),
      async reply(body, status = 200) {
        resolve({ ok: status < 400, status, json: async () => body, text: async () => "" });
        await flush();
      },
    });
  });
  Object.assign(globalThis, { window: browser, document: page, WebSocket: Socket, fetch });
  let sync;
  t.after(() => {
    sync?.stop();
    delete globalThis.window;
    delete globalThis.document;
    Object.assign(globalThis, previous);
  });
  const [client, store, counters] = loadPortalModule([
    "lib/orders/client-sync.ts",
    "lib/orders/status-store.ts",
    "lib/orders/client-stats-store.ts",
  ]);
  let state, firstPaint;
  sync = client.startOrderSync((next) => {
    state = next;
    if (next.orders.length && !firstPaint) {
      firstPaint = { statuses: store.getStatusSnapshot(), stats: counters.getStatsSnapshot() };
    }
  });
  return {
    get state() { return state; },
    get firstPaint() { return firstPaint; },
    requests, sockets, page, browser, store, counters, sync,
    async tick(ms) { t.mock.timers.tick(ms); await flush(); },
  };
}

test("first HTTP paint includes completed statuses and stats without waiting for the socket", async (t) => {
  const a = await tablet(t);
  assert.equal(a.requests[0].url, "/soho/api/orders");
  assert.equal(a.sockets[0].url, "wss://board.invalid/soho/api/orders/stream");
  await a.requests[0].reply(initial);
  assert.deepEqual(a.state.orders, [old]);
  assert.deepEqual(a.firstPaint, { statuses: initial.statuses, stats });
});

test("late HTTP cannot erase a live order or revert a status received while loading", async (t) => {
  const a = await tablet(t);
  const ws = a.sockets[0];
  ws.open();
  ws.message({ ...snapshot, statuses: {} });
  ws.message({ type: "upsert", order: fresh, at: now });
  ws.message({ type: "status", orderId: old.id, status: "completed", updatedAt: now });
  await a.requests[0].reply({ ...initial, statuses: {} });
  assert.ok(a.state.orders.some((o) => o.id === fresh.id));
  assert.equal(a.store.getStatusSnapshot()[old.id].status, "completed");
  assert.equal(a.state.fetchedAt, now);
});

test("full reconciliation repairs a missed order while live updates keep arriving", async (t) => {
  const a = await tablet(t);
  const missed = { id: "missed", created_at: initial.fetchedAt };
  const ws = a.sockets[0];
  ws.open();
  ws.message({ ...snapshot, statuses: {} });
  await a.requests[0].reply({ ...initial, statuses: {} });
  const reconcile = a.sync.refresh();
  ws.message({ type: "upsert", order: fresh, at: now });
  ws.message({ type: "status", orderId: old.id, status: "completed", updatedAt: now });
  await a.requests[1].reply({ ...initial, orders: [old, missed], statuses: {} });
  await reconcile;
  assert.deepEqual(a.state.orders.map((o) => o.id).sort(), [missed.id, fresh.id, old.id].sort());
  assert.deepEqual(a.store.getStatusSnapshot()[old.id], { status: "completed", updatedAt: now });
  assert.equal(a.state.fetchedAt, now);
});

test("a socket snapshot captured before Done cannot undo a newer saved status", async (t) => {
  const a = await tablet(t);
  await a.requests[0].reply({ ...initial, statuses: {} });
  const save = a.store.setOrderStatus(old.id, "completed", old.created_at);
  await a.requests[1].reply({ status: "completed", updatedAt: now });
  await save;
  a.sockets[0].open();
  a.sockets[0].message({ ...snapshot, capturedAt: initial.fetchedAt, statuses: {} });
  assert.equal(a.store.getStatusSnapshot()[old.id]?.status, "completed");
});

test("a completed ticket can disappear and return without becoming pending", async (t) => {
  const a = await tablet(t);
  const ws = a.sockets[0];
  ws.open();
  ws.message(snapshot);
  ws.message({ type: "remove", orderId: old.id, at: now });
  assert.deepEqual(a.state.orders, []);
  ws.message({ type: "upsert", order: old, at: now, status: done });
  assert.deepEqual(a.state.orders, [old]);
  assert.deepEqual(a.store.getStatusSnapshot()[old.id], done);
});

test("a response captured before a Done tap cannot erase the acknowledged completion", async (t) => {
  const a = await tablet(t);
  await a.requests[0].reply({ ...initial, statuses: {} });
  const pending = a.sync.refresh();
  const save = a.store.setOrderStatus(old.id, "completed", old.created_at);
  await flush();
  await a.requests[2].reply({ ok: true, orderId: old.id, status: "completed", updatedAt: now });
  await save;
  await a.requests[1].reply({ ...initial, statuses: {} });
  await pending;
  assert.equal(a.store.getStatusSnapshot()[old.id]?.status, "completed");
});

test("a dropped stream falls back immediately and a replaced socket cannot change the board", async (t) => {
  const a = await tablet(t);
  await a.requests[0].reply(initial);
  const ws = a.sockets[0];
  ws.open();
  ws.message(snapshot);
  ws.drop();
  assert.equal(a.state.live, false);
  await a.requests[1].reply({ ...initial, orders: [old, fresh], fetchedAt: now });
  assert.equal(a.state.orders.length, 2);
  await a.tick(3000);
  assert.equal(a.sockets.length, 2);
  a.sockets[1].open();
  a.sockets[1].message({ ...snapshot, orders: [old, fresh], at: now });
  ws.message({ ...snapshot, statuses: {}, orders: [] });
  ws.drop();
  assert.equal(a.state.live, true);
  assert.equal(a.state.orders.length, 2);
  assert.deepEqual(a.store.getStatusSnapshot()[old.id], done);
});

test("failed initial sync recovers automatically, preserving the completed status", async (t) => {
  const a = await tablet(t);
  await a.requests[0].reply({}, 503);
  assert.ok(a.state.error);
  await a.tick(10000);
  await a.requests[1].reply(initial);
  assert.equal(a.state.error, null);
  assert.deepEqual(a.state.orders, [old]);
  assert.deepEqual(a.store.getStatusSnapshot()[old.id], done);
});

test("an unresponsive open socket is detected and replaced without a page reload", async (t) => {
  const a = await tablet(t);
  await a.requests[0].reply(initial);
  const ws = a.sockets[0];
  ws.open();
  ws.message(snapshot);
  for (let i = 0; i < 40; i++) await a.tick(1000);
  assert.ok(ws.sent.includes("ping"));
  assert.equal(ws.readyState, 3);
  assert.ok(a.sockets.length > 1);
  assert.ok(a.requests.length > 1);
});

test("a healthy stream still reconciles a missed order from a full snapshot", async (t) => {
  const a = await tablet(t);
  await a.requests[0].reply(initial);
  const ws = a.sockets[0];
  ws.open();
  ws.message(snapshot);
  await a.tick(15000);
  ws.message({ type: "ping", at: new Date().toISOString() });
  await a.tick(15000);
  assert.equal(a.sockets.length, 1);
  await a.requests[1].reply({ ...initial, orders: [old, fresh], fetchedAt: now });
  assert.ok(a.state.orders.some((o) => o.id === fresh.id));
});

test("returning to a tablet resyncs, while unmount stops all reconnects and listeners", async (t) => {
  const a = await tablet(t);
  await a.requests[0].reply(initial);
  a.sockets[0].open();
  a.page.visibilityState = "hidden";
  a.page.dispatchEvent(new Event("visibilitychange"));
  a.page.visibilityState = "visible";
  a.page.dispatchEvent(new Event("visibilitychange"));
  await flush();
  assert.equal(a.sockets.length, 2);
  assert.equal(a.requests.length, 2);
  a.sync.stop();
  a.browser.dispatchEvent(new Event("online"));
  a.browser.dispatchEvent(new Event("pageshow"));
  a.page.dispatchEvent(new Event("visibilitychange"));
  await a.tick(90000);
  assert.equal(a.sockets.length, 2);
  assert.equal(a.requests.length, 2);
  assert.ok(a.sockets.every((s) => s.readyState === 3));
});

test("day rollover resets tickets and statuses and ignores a delayed response from yesterday", async (t) => {
  const a = await tablet(t);
  const ws = a.sockets[0];
  ws.open();
  ws.message(snapshot);
  t.mock.timers.setTime(Date.parse("2026-12-16T00:00:00.000Z"));
  ws.message({
    ...snapshot, orders: [], statuses: {}, day: "2026-12-16",
    at: "2026-12-16T00:00:00.000Z",
    stats: { served: 0, late: 0, avgPrepMs: null, onTimePct: null },
  });
  await a.requests[0].reply(initial);
  assert.deepEqual(a.state.orders, []);
  assert.deepEqual(a.store.getStatusSnapshot(), {});
  assert.equal(a.counters.getStatsSnapshot().served, 0);
});

test("a buffered stream event delivered after midnight cannot reopen yesterday's order", async (t) => {
  const a = await tablet(t);
  const ws = a.sockets[0];
  ws.open();
  ws.message(snapshot);
  t.mock.timers.setTime(Date.parse("2026-12-16T00:00:01.000Z"));
  ws.message({ type: "upsert", order: old, at: "2026-12-15T23:59:59.000Z" });
  assert.deepEqual(a.state.orders, []);
  assert.deepEqual(a.store.getStatusSnapshot(), {});
});

test("rapid Ready then Done gestures persist in order without flashing Ready on acknowledgement", async (t) => {
  const a = await tablet(t);
  await a.requests[0].reply({ ...initial, statuses: {} });
  const ready = a.store.setOrderStatus(old.id, "ready", old.created_at);
  const finish = a.store.setOrderStatus(old.id, "completed", old.created_at);
  await flush();
  assert.equal(a.requests.length, 2);
  assert.equal(a.requests[1].body.status, "ready");
  await a.requests[1].reply({ ok: true, orderId: old.id, status: "ready", updatedAt: now });
  assert.equal(a.store.getStatusSnapshot()[old.id].status, "completed");
  assert.equal(a.requests[2].body.status, "completed");
  await a.requests[2].reply({ ok: true, orderId: old.id, status: "completed", updatedAt: now });
  await Promise.all([ready, finish]);
  assert.equal(a.store.getStatusSnapshot()[old.id].status, "completed");
});

test("a rejected status write rolls back to the saved state and exposes an error", async (t) => {
  const a = await tablet(t);
  await a.requests[0].reply(initial);
  const save = a.store.setOrderStatus(old.id, "ready", old.created_at);
  await flush();
  await a.requests[1].reply({ error: "save_failed" }, 503);
  await save;
  assert.deepEqual(a.store.getStatusSnapshot()[old.id], done);
  assert.ok(a.store.getStatusError());
});
