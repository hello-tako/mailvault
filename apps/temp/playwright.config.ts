import { defineConfig, devices } from "@playwright/test";

/**
 * Landing-card e2e: the MailVault landing (main worker serving apps/web/dist) talks to the
 * temp API (wrangler dev of this worker) cross-origin, exactly like production
 * (landing origin → temp workers.dev). Ports: TEMP_PORT (API), WEB_PORT (landing).
 */
const TEMP_PORT = Number(process.env.TEMP_PORT ?? 8790);
const WEB_PORT = Number(process.env.WEB_PORT ?? 8791);

export default defineConfig({
  testDir: "e2e",
  testMatch: /.*\.spec\.ts$/,
  timeout: 60_000,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI ? "line" : "list",
  use: { baseURL: `http://127.0.0.1:${WEB_PORT}`, trace: "retain-on-failure", locale: "vi-VN", timezoneId: "Asia/Ho_Chi_Minh" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "phone", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } } },
  ],
  webServer: [
    { command: "bash e2e/serve.sh", url: `http://127.0.0.1:${TEMP_PORT}/api/v1/status`, reuseExistingServer: !process.env.CI, timeout: 120_000, env: { TEMP_PORT: String(TEMP_PORT) } },
    { command: "bash e2e/serve-web.sh", url: `http://127.0.0.1:${WEB_PORT}/api/health`, reuseExistingServer: !process.env.CI, timeout: 180_000, env: { WEB_PORT: String(WEB_PORT) } },
  ],
});
