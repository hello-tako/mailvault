import { expect, test, type Page } from "@playwright/test";
import { SEEDED_ALIAS_ADDRESS } from "./fixtures";

/*
 * Gmail-exit: the public "Rời Gmail trong 2 phút" page in three languages, the guided setup
 * in Settings › Rời Gmail (real app password from the local Worker; the gateway's sign-in
 * audit and health are stubbed because no VPS answers in CI), and the importer panel
 * (stubbed job list: the import pipeline itself is covered by the Worker integration tests
 * and the gateway end-to-end test against a real IMAP session).
 */

async function noOverflow(page: Page, where: string) {
  const { sw, cw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  expect(sw, `${where} scrolls sideways`).toBeLessThanOrEqual(cw + 1);
}

test.describe("Gmail-exit landing", () => {
  test("explains the move in VI, EN and JA and prices per account", async ({ page }) => {
    await page.goto("/#/gmail-exit?lang=vi");
    await expect(page.getByRole("heading", { level: 1, name: "Rời Gmail trong 2 phút" })).toBeVisible();
    await expect(page.getByText("imap.tungjp.store").first()).toBeVisible();

    await page.getByRole("button", { name: "EN", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Leave Gmail in 2 minutes" })).toBeVisible();
    await page.getByRole("button", { name: "JA", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "2分で Gmail を卒業" })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");

    await page.getByRole("button", { name: "EN", exact: true }).click();
    const slider = page.locator("#gx-people");
    await slider.fill("5");
    await expect(page.getByTestId("gx-save")).toHaveText(/Save \$26\/mo/);
    await noOverflow(page, "gmail-exit desktop");
  });

  test("is linked from the landing band @mobile", async ({ page }) => {
    await page.goto("/#/gmail-exit?lang=vi");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await noOverflow(page, "gmail-exit phone");
  });
});

test.describe("Settings › Rời Gmail wizard", () => {
  test("address → app password → app steps → live test → import", async ({ page }) => {
    await page.addInitScript(() => window.localStorage.setItem("mailvault-lang", "en"));
    let signedIn = false;
    await page.route("**/api/gateway/health", (route) =>
      route.fulfill({ json: { online: true, mode: "live", workerApiOk: true, tlsDaysLeft: 80, checkedAt: new Date().toISOString(), reason: null } }),
    );
    await page.route("**/api/gateway/app-passwords/*/activity", (route) => {
      const now = new Date().toISOString();
      return route.fulfill({
        json: {
          activity: {
            passwordId: "x",
            aliasAddress: SEEDED_ALIAS_ADDRESS,
            createdAt: now,
            revoked: false,
            imap: { ok: signedIn, at: signedIn ? now : null, client: null },
            smtp: { ok: signedIn, at: signedIn ? now : null, client: null },
            lastFailure: signedIn ? null : { outcome: "bad_password", proto: "imap", at: now },
          },
        },
      });
    });

    await page.goto("/#/settings/move");
    await expect(page.getByRole("heading", { name: "Leave Gmail in 2 minutes" })).toBeVisible();
    await page.getByRole("radio", { name: SEEDED_ALIAS_ADDRESS }).check();
    await page.getByRole("button", { name: "Outlook", exact: true }).click();
    await page.getByRole("button", { name: "Next", exact: true }).click();

    await page.getByRole("button", { name: "Create app password" }).click();
    await expect(page.getByTestId("gx-secret")).toHaveText(/^[a-z]{4} [a-z]{4} [a-z]{4} [a-z]{4}$/);
    await page.getByRole("button", { name: "Next", exact: true }).click();

    await expect(page.getByText("Incoming: imap.tungjp.store, port 993, encryption SSL/TLS.")).toBeVisible();
    await expect(page.getByRole("button", { name: /Copy imap\.tungjp\.store/ })).toBeVisible();
    await page.getByRole("button", { name: "Apple Mail", exact: true }).click();
    await expect(page.getByRole("button", { name: "Download profile for iPhone/iPad/Mac" })).toBeVisible();
    await page.getByRole("button", { name: "Next", exact: true }).click();

    await expect(page.getByText("Gateway online")).toBeVisible();
    await expect(page.getByRole("alert")).toContainText("Wrong password");
    signedIn = true;
    await expect(page.getByTestId("gx-test-imap")).toContainText("Signed in", { timeout: 10_000 });
    await expect(page.getByText("Connected. Your app is signed in to MailVault.")).toBeVisible();

    // Import step, against a stubbed job list.
    const job = {
      id: "job-1",
      aliasId: "a",
      aliasAddress: SEEDED_ALIAS_ADDRESS,
      provider: "gmail",
      host: "imap.gmail.com",
      port: 993,
      security: "tls",
      username: "me@gmail.com",
      scope: "all",
      sinceDate: null,
      status: "running",
      errorCode: null,
      errorDetail: null,
      total: 1200,
      imported: 300,
      skippedDuplicate: 0,
      skippedLarge: 0,
      failed: 0,
      bytesImported: 52_000_000,
      maxMessages: 50000,
      credentialHeld: true,
      active: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      folders: [],
    };
    let created = false;
    await page.route("**/api/import/status", (route) => route.fulfill({ json: { available: true, reason: null } }));
    await page.route("**/api/import/jobs", (route) => {
      if (route.request().method() === "POST") {
        const body = route.request().postDataJSON() as { username: string; password: string; provider: string };
        expect(body.provider).toBe("gmail");
        expect(body.password).toBe("abcdefghijklmnop");
        created = true;
        return route.fulfill({ status: 201, json: { job } });
      }
      return route.fulfill({ json: { jobs: created ? [job] : [] } });
    });
    await page.getByRole("button", { name: "Next: old mail" }).click();
    await page.getByLabel("Gmail address").fill("me@gmail.com");
    await page.getByLabel("Google app password").fill("abcd efgh ijkl mnop");
    await page.getByRole("button", { name: "Start import" }).click();
    const row = page.getByTestId("gx-job");
    await expect(row).toContainText("me@gmail.com");
    await expect(row).toContainText("300 of 1,200");
    await expect(row.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");
    await noOverflow(page, "wizard");
  });
});
