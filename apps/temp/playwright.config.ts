import { defineConfig, devices } from "@playwright/test";

/** Smoke e2e against `wrangler dev` (real worker, TempInbox DO, local D1). */
export default defineConfig({
  testDir: "e2e",
  testMatch: /.*\.spec\.ts$/,
  timeout: 45_000,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI ? "line" : "list",
  use: { baseURL: "http://127.0.0.1:8790", trace: "retain-on-failure", locale: "vi-VN", timezoneId: "Asia/Ho_Chi_Minh" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "phone", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } } },
  ],
  webServer: {
    command: "bash e2e/serve.sh",
    url: "http://127.0.0.1:8790/vi/",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
