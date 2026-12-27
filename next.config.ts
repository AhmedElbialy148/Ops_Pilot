import type { NextConfig } from "next";

const config: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  agentRules: false,
  experimental: { agentUpgrade: false },
  // LangChain loads an optional package that the bundler cannot find, so these stay outside the bundle.
  serverExternalPackages: [
    "pg", "@langchain/core", "@langchain/google", "@langchain/langgraph", "@langchain/langgraph-checkpoint-postgres",
  ],
  turbopack: { root: import.meta.dirname },
};

export default config;
