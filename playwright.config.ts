import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.PORT ?? 3100);

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.e2e.ts",
  fullyParallel: true,
  // More browsers than this overload the development server and cause false failures.
  workers: process.env.CI ? undefined : 4,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: `http://localhost:${port}`, trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "mobile", use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 } } },
  ],
  webServer: {
    command: "node scripts/dev.mjs",
    // Recorded AI replies, so that tests never call a provider, even when .env.local has a key.
    env: { PORT: String(port), AI_MODE: "recorded", GUEST_RUNS_ENABLED: "on" },
    url: `http://localhost:${port}/api/health`,
    // A server started by hand could be using a real AI key.
    reuseExistingServer: false,
    timeout: 240_000,
  },
});
