import type { NextConfig } from "next";

const config: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  agentRules: false,
  experimental: { agentUpgrade: false },
  serverExternalPackages: ["pg"],
  turbopack: { root: import.meta.dirname },
};

export default config;
