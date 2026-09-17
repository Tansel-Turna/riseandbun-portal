import type { NextConfig } from "next";

const nextConfig: NextConfig = {
};

export default nextConfig;

// Gives `next dev` access to the Durable Object binding.
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";
initOpenNextCloudflareForDev();
