import { expect, test } from "@playwright/test";

test("workspace shell loads inbox and the API reports healthy", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".gmail-shell")).toBeVisible();
  await expect(page.locator(".gmail-rail")).toBeVisible();
  await expect(page.locator(".inbox-bar")).toBeVisible();
  await expect(page.locator(".msg-list .msg")).toHaveCount(5);

  const health = await page.request.get("/api/health");
  expect(health.status()).toBe(200);
  const body = (await health.json()) as { ok: boolean };
  expect(body.ok).toBe(true);
});

test("primary navigation switches between inbox, console, and settings", async ({ page }) => {
  await page.goto("/");
  await page.locator(".gmail-rail-footer").getByRole("link", { name: /Admin Console/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Workspace Overview" })).toBeVisible();

  await page.locator(".console-nav").getByRole("link", { name: "Domains" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Domains" })).toBeVisible();

  await page.locator(".console-nav").getByRole("link", { name: "Aliases" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Aliases" })).toBeVisible();

  await page.locator(".console-nav").getByRole("link", { name: "Security" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Security" })).toBeVisible();

  await page.locator(".console-nav").getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();

  await page.locator(".gmail-topbar").getByRole("link", { name: /MailVault/ }).click();
  await expect(page.locator(".msg-list .msg")).toHaveCount(5);
});
