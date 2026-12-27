import { expect, test } from "@playwright/test";

test("workspace shell loads inbox and the API reports healthy", async ({ page }) => {
  await page.goto("/#/inbox?tab=all");
  await expect(page.locator(".app-rail")).toBeVisible();
  await expect(page.locator(".list-head")).toBeVisible();
  await expect(page.locator(".msg-list .msg")).toHaveCount(5);

  const health = await page.request.get("/api/health");
  expect(health.status()).toBe(200);
  const body = (await health.json()) as { ok: boolean };
  expect(body.ok).toBe(true);
});

test("primary navigation: the rail reaches Settings, its section nav reaches every page", async ({ page }) => {
  await page.goto("/#/inbox");
  await page.locator(".app-rail").getByRole("link", { name: "Settings" }).click();
  await expect(page).toHaveURL(/#\/settings/);

  const nav = page.locator(".stg-nav");
  for (const name of ["Overview & limits", "Domains", "Addresses (aliases)", "Account & security", "Appearance"]) {
    await nav.getByRole("link", { name, exact: true }).click();
    await expect(page.locator(".stg-main").getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
  }

  // Old addresses still land somewhere sensible.
  await page.goto("/#/console/security");
  await expect(page).toHaveURL(/#\/settings\/account$/);
  await page.goto("/#/domains");
  await expect(page).toHaveURL(/#\/settings\/domains$/);

  await page.locator(".app-rail").getByRole("link", { name: "MailVault" }).click();
  await expect(page.locator(".msg-list .msg").first()).toBeVisible();
});
