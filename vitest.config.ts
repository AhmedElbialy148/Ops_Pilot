import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const alias = {
  "@": fileURLToPath(new URL("./src", import.meta.url)),
  // `server-only` throws outside a React Server build; tests are server code.
  "server-only": fileURLToPath(new URL("./tests/smoke/server-only.ts", import.meta.url)),
};

const project = (name: string, include: string[], extra = {}) => ({
  resolve: { alias },
  test: { name, include, environment: "node" as const, ...extra },
});

export default defineConfig({
  test: {
    projects: [
      project("unit", ["tests/**/*.test.ts"], { exclude: ["tests/**/*.db.test.ts", "tests/**/*.perf.test.ts"] }),
      // These two need the local Supabase stack (npx supabase start). Their limits only stop what hangs: on a busy computer
      // a test can wait long for its turn. What has to be fast is measured in the test itself.
      project("db", ["tests/**/*.db.test.ts"], { globalSetup: "./tests/smoke/local-stack.ts", testTimeout: 60_000, hookTimeout: 60_000 }),
      project("perf", ["tests/**/*.perf.test.ts"], { globalSetup: "./tests/smoke/local-stack.ts", testTimeout: 60_000, fileParallelism: false }),
    ],
  },
});
