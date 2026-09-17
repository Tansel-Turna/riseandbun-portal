/**
 * Mirror the Worker's plain bindings into `process.env`.
 *
 * OpenNext populates `process.env` inside its own fetch handler, so anything
 * that runs *before* or *outside* that handler sees an empty `process.env`:
 *
 *   - the WebSocket upgrade, which the entrypoint answers without calling
 *     into Next at all (a Next route handler cannot return a 101)
 *   - a Durable Object alarm, which has no request behind it
 *   - a scheduled (cron) invocation
 *
 * Both the session verifier and the Square OAuth config read their values
 * from `process.env`, so those paths would throw on a cold isolate. This is
 * cheap and idempotent; call it at the top of every such entry point.
 */
export function populateProcessEnv(env: object): void {
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string" && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}
