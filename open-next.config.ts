import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// The board is rendered client-side from the WebSocket feed, so there is no
// ISR/revalidate to cache. State lives in the Durable Object instead.
export default defineCloudflareConfig();
