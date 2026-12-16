import assert from "node:assert/strict";
import test from "node:test";
import { loadPortalModule } from "./load-portal.mjs";

const { squareFetch, SquareApiError } = loadPortalModule("lib/square/client.ts", {
  "./oauth": { getOAuthConfig: () => ({ baseUrl: "https://square.invalid" }) },
  "./token-store": { isTokenFresh: () => true },
});
const request = (signal) => squareFetch("soho", { read: async () => ({}) }, "/orders", { signal });

test("Square cancels the timer after reading the body, including on errors", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const signals = [];
  t.mock.method(globalThis, "fetch", async (_, { signal }) => {
    signals.push(signal);
    if (signals.length === 3) throw new Error("offline");
    if (signals.length === 4) return new Response("not json");
    return new Response('{"ok":true}', { status: signals.length === 1 ? 200 : 503 });
  });
  assert.deepEqual(await request(), { ok: true });
  await assert.rejects(request(), SquareApiError);
  await assert.rejects(request(), /offline/);
  await assert.rejects(request(), SyntaxError);
  t.mock.timers.tick(9000);
  for (const signal of signals) assert.equal(signal.aborted, false);
});

for (const phase of ["fetch", "body", "caller"]) {
  test(`Square request cancellation: ${phase}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const caller = new AbortController();
    let active;
    t.mock.method(globalThis, "fetch", (_, { signal }) => {
      active = signal;
      const hang = () => new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return phase === "body" ? { ok: true, text: hang } : hang();
    });
    const pending = request(phase === "caller" ? caller.signal : undefined);
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(7999);
    assert.equal(active.aborted, false);
    if (phase === "caller") caller.abort();
    else t.mock.timers.tick(1);
    assert.equal(active.aborted, true);
    await assert.rejects(pending);
  });
}
