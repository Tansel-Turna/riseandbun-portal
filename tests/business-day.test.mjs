import assert from "node:assert/strict";
import test from "node:test";
import { loadPortalModule } from "./load-portal.mjs";

const { londonDay, londonMidnightIso } = loadPortalModule("lib/orders/business-day.ts");

function check(instant, date, midnight) {
  const at = new Date(instant);
  assert.equal(londonDay(at), date, instant);
  assert.equal(londonMidnightIso(at), new Date(midnight).toISOString(), instant);
}

test("London's winter day changes at UTC midnight", () => {
  check("2026-12-31T23:59:59.999Z", "2026-12-31", "2026-12-31T00:00Z");
  check("2027-01-01T00:00Z", "2027-01-01", "2027-01-01T00:00Z");
});

test("London's summer day changes one hour before UTC midnight", () => {
  check("2026-07-05T22:59:59.999Z", "2026-07-05", "2026-07-04T23:00Z");
  check("2026-07-05T23:00Z", "2026-07-06", "2026-07-05T23:00Z");
});

test("the 23-hour spring day keeps its GMT start after the clocks advance", () => {
  check("2026-03-29T00:59Z", "2026-03-29", "2026-03-29T00:00Z");
  check("2026-03-29T01:00Z", "2026-03-29", "2026-03-29T00:00Z");
  check("2026-03-29T23:00Z", "2026-03-30", "2026-03-29T23:00Z");
});

test("both occurrences of 01:30 in autumn belong to the same 25-hour day", () => {
  check("2026-10-25T00:30Z", "2026-10-25", "2026-10-24T23:00Z");
  check("2026-10-25T01:30Z", "2026-10-25", "2026-10-24T23:00Z");
  check("2026-10-26T00:00Z", "2026-10-26", "2026-10-26T00:00Z");
});

test("paginated Square reads share one London day and keep the newest copy per ID", async (t) => {
  const now = Date.parse("2026-07-05T23:15:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const pages = [];
  const { getTodayOrders } = loadPortalModule("lib/square/orders.ts", {
    "./client": {
      async squareFetch(tenant, _store, path, { body }) {
        assert.equal(tenant, "soho");
        if (path === "/v2/locations") return { locations: [{ id: "shop", status: "ACTIVE" }] };
        assert.equal(path, "/v2/orders/search");
        pages.push(body);
        if (!body.cursor) {
          t.mock.timers.tick(1000);
          return { orders: [{ id: "A", version: 2 }, { id: "B", version: 1 }], cursor: "next" };
        }
        return { orders: [{ id: "A", version: 1 }, { id: "B", version: 3 }] };
      },
    },
  });
  const orders = await getTodayOrders("soho", {});
  assert.deepEqual(orders.map(o => [o.id, o.version]), [["A", 2], ["B", 3]]);
  assert.equal(pages.length, 2);
  assert.deepEqual(pages[0].query.filter.date_time_filter.created_at, {
    start_at: "2026-07-05T23:00:00.000Z",
    end_at: "2026-07-05T23:15:00.000Z",
  });
  assert.deepEqual(pages[0].query, pages[1].query);
});
