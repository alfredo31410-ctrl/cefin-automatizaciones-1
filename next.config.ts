import type { NextConfig } from "next";
import { resolve } from "node:path";

const projectRoot = resolve(__dirname);
const nextConfig: NextConfig = {
  turbopack: { root: projectRoot },
  outputFileTracingRoot: projectRoot,
  experimental: {
    agentUpgrade: "security",
  },
};

export default nextConfig;
