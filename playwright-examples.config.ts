import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/examples",
  globalTeardown: "./tests/examples/global-teardown.ts",
  fullyParallel: false,
  retries: 0,
  timeout: 45_000,
  expect: { timeout: 15_000 },
  webServer: {
    command: "pnpm examples:dev:runtime",
    url: "http://127.0.0.1:7400",
    timeout: 240_000,
    reuseExistingServer: false,
  },
  use: { headless: true },
  projects: [{ name: "chromium", use: devices["Desktop Chrome"] }],
});
