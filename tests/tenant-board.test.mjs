import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { loadPortalModule } from "./load-portal.mjs";

const morning = Date.parse("2026-12-15T09:30:00Z");
const order = (id, created_at = "2026-12-15T09:22:00Z") => ({
  id, created_at, version: 1, state: "COMPLETED",
});

// Exercise the actual board and SQL queries. Replace only Cloudflare's
// host bindings and the external Square/network boundaries.
function setup(t, pull) {
  t.mock.timers.enable({ apis: ["Date"], now: morning });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const events = [];
  const socket = { send: (payload) => events.push(JSON.parse(payload)) };
  const ctx = {
    blockConcurrencyWhile: (fn) => fn(),
    getWebSockets: () => [socket],
    storage: {
      getAlarm: async () => null,
      setAlarm: async () => {},
      sql: {
        exec(sql, ...params) {
          if (!params.length && !sql.trim().startsWith("SELECT")) {
            db.exec(sql);
            return;
          }
          const rows = db.prepare(sql).all(...params);
          return { toArray: () => rows, one: () => rows[0] };
        },
      },
    },
  };
  const { TenantBoard } = loadPortalModule("lib/realtime/tenant-board.ts", {
    "cloudflare:workers": {
      DurableObject: class {
        constructor(ctx, env) { this.ctx = ctx; this.env = env; }
      },
    },
    "@/lib/cloudflare/process-env": { populateProcessEnv() {} },
    "@/lib/square/orders": { getTodayOrders: pull },
    "@/lib/square/food-items": {
      markFoodLineItems: async (_, orders) => orders,
      orderHasNonFoodItem: () => true,
    },
    "@/lib/square/client": { SquareNotConnectedError: class extends Error {} },
    "@/lib/square/merchant": {},
    "@/lib/square/catalog": {},
    "@/lib/square/token-store": { decryptToken: async () => ({ merchantId: "shop" }) },
  });
  const create = () => new TenantBoard(ctx, {});
  const board = create();
  db.exec(`INSERT INTO kv VALUES ('squareToken', '"mock"')`);
  const hook = (id) => board.handleWebhookEvent("soho", id, "shop");
  const read = () => board.getSnapshot("soho");
  return { board, events, db, create, hook, read };
}

test("same-day tickets stay done after 18:00, temporary omission and hibernation", async (t) => {
  const ticket = order("coffee");
  let source = [ticket];
  const { board, events, hook, read, create } = setup(t, async () => source);
  await read();
  await board.setStatus("soho", ticket.id, "ready", ticket.created_at);
  await board.setStatus("soho", ticket.id, "completed", ticket.created_at);
  assert.equal((await read()).stats.served, 1);
  source = [];
  await hook("omitted");
  assert.equal((await read()).orders.length, 0);
  assert.equal(events.at(-1).type, "remove");

  t.mock.timers.tick(9 * 3_600_000);
  await board.resetDaily();
  source = [ticket, order("next", "2026-12-15T18:20:00Z")];
  await hook("restored");
  const restored = events.find(e => e.type === "upsert" && e.order.id === ticket.id);
  assert.equal(restored.status.status, "completed");
  assert.equal(events.some(e => e.type === "status-reset"), false);
  const snapshot = await create().getSnapshot("soho");
  assert.equal(snapshot.stats.served, 0);
  assert.equal(snapshot.statuses.coffee.status, "completed");
  assert.equal(snapshot.orders.length, 2);
  assert.equal(snapshot.statuses.next, undefined, "paid does not imply served");
});

test("a next-day read and live stream never replay yesterday, even when Square is down", async (t) => {
  const { board, events, read } = setup(t, async () => {
    if (Date.now() > morning) throw new Error("offline");
    return [order("old")];
  });
  await read();
  await board.setStatus("soho", "old", "completed", order("old").created_at);
  events.length = 0;
  t.mock.timers.tick(86_400_000);
  t.mock.method(console, "error", () => {});
  const snapshot = await read();
  assert.equal(snapshot.day, "2026-12-16");
  assert.equal(snapshot.error, "refresh_failed");
  assert.deepEqual(snapshot.orders, []);
  assert.deepEqual(snapshot.statuses, {});
  assert.equal(snapshot.fetchedAt, null);
  assert.equal(events[0].type, "snapshot");
  assert.deepEqual(events[0].orders, []);
  assert.equal(await board.setStatus("soho", "old", "ready", order("old").created_at), null);
  assert.equal((await read()).stats.served, 0);
});

test("first read migrates a warm deployment without reviving finished tickets", async (t) => {
  const { db, read, board, create } = setup(t, async () => [order("old")]);
  await read();
  await board.setStatus("soho", "old", "completed");
  db.exec("DELETE FROM kv WHERE k = 'boardDay'");
  const snapshot = await create().getSnapshot("soho");
  assert.equal(snapshot.statuses.old.status, "completed");
  assert.equal(snapshot.orders.length, 1);
});

test("parallel readers share a search and a burst of 40 events needs only one follow-up", async (t) => {
  let searches = 0;
  const first = Promise.withResolvers();
  const { hook, read, events } = setup(t, async (tenant) => {
    assert.equal(tenant, "soho");
    if (++searches === 1) return first.promise;
    return [order("A"), order("new")];
  });
  const readers = [read(), read(), read()];
  const jobs = Array.from({ length: 40 }, (_, i) => hook(String(i)));
  const duplicate = hook("12");
  await new Promise(setImmediate);
  assert.equal(searches, 1);
  first.resolve([order("A")]);
  await Promise.all([...jobs, ...readers]);
  assert.equal((await duplicate).fresh, false);
  assert.equal((await hook("12")).fresh, false);
  assert.equal(searches, 2);
  assert.deepEqual(events.filter(e => e.type === "upsert").map(e => e.order.id), ["new"]);
  assert.equal((await read()).orders.length, 2);
});

test("failed webhooks can be retried and successful ones survive hibernation", async (t) => {
  let pulls = 0;
  const { board, read, hook, create } = setup(t, async () => {
    if (++pulls === 2) throw new Error("temporary outage");
    return [order(String(pulls))];
  });
  t.mock.method(console, "error", () => {});
  assert.equal((await board.handleWebhookEvent("soho", "a", "other")).owned, false);
  assert.equal(pulls, 0);
  await read();
  assert.equal((await hook("a")).failed, true);
  const cached = await read();
  assert.equal(cached.orders[0].id, "1");
  assert.equal(cached.error, "refresh_failed");
  assert.equal((await hook("a")).fresh, true);
  assert.equal((await read()).error, undefined);
  assert.equal((await read()).orders[0].id, "3");
  assert.equal((await create().handleWebhookEvent("soho", "a", "shop")).fresh, false);
  assert.equal(pulls, 3);
});

test("a delayed search crossing London midnight cannot write old tickets", async (t) => {
  const slow = Promise.withResolvers();
  let calls = 0;
  const { read, events } = setup(t, async () => ++calls === 1 ? slow.promise : [
    order("old"), order("new", "2026-12-16T09:00:00Z"),
  ]);
  const pending = read();
  t.mock.timers.tick(86_400_000);
  slow.resolve([order("old")]);
  assert.deepEqual((await pending).orders, []);
  assert.deepEqual((await read()).orders.map(o => o.id), ["new"]);
  assert.equal(events.some(e => e.orders?.some(o => o.id === "old")), false);
});

test("a connected tablet gets an alarm update even if a webhook is lost", async (t) => {
  let calls = 0;
  const { read, events, board } = setup(t, async () => ++calls === 1 ? [] : [order("new")]);
  await read();
  t.mock.timers.tick(30_000);
  await board.alarm();
  assert.equal(events.at(-1).type, "upsert");
  assert.equal(events.at(-1).order.id, "new");
  await read();
  assert.equal(calls, 2);
});
