import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/electron",
  fullyParallel: false,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  webServer: {
    command: "pnpm --filter @tracera/example-electron-renderer dev",
    url: "http://127.0.0.1:7308",
    timeout: 120_000,
    reuseExistingServer: false,
  },
});
