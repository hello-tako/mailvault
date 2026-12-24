import { mkdir } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { resetSeededMail, SEEDED_MAILS } from "./fixtures";

test("mobile stream selection stays separate from desktop after resizing", async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  await page.goto("/#/inbox");
  await resetSeededMail(page);
  await page.reload();
  await expect(page.locator(".msg-list .msg")).toHaveCount(5);

  await page.getByRole("button", { name: "Filters" }).click();
  const mobileStreams = page.getByRole("dialog").getByRole("tablist", { name: "Inbox stream filters" });
  await mobileStreams.getByRole("tab", { name: "VIP" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Priority" })).toBeVisible();

  await page.setViewportSize({ width: 1280, height: 800 });
  const desktopStreams = page.locator(".split-stream-bar");
  await expect(desktopStreams).toBeVisible();
  await expect(desktopStreams.getByRole("tab", { name: "All", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".msg-list .msg")).toHaveCount(5);
  await expect(page.locator(".qs-mobile-header")).toBeHidden();
  await expect(page.locator(".mobile-bottom-nav")).toBeHidden();

  await desktopStreams.getByRole("tab", { name: /^VIP\b/ }).click();
  await expect(desktopStreams.getByRole("tab", { name: /^VIP\b/ })).toHaveAttribute("aria-selected", "true");
  await desktopStreams.getByRole("tab", { name: "All", exact: true }).click();
  await expect(page.locator(".msg-list .msg")).toHaveCount(5);
});

test("desktop 1280px smoke preserves the mail shell and core workflows", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/#/inbox");
  await resetSeededMail(page);
  await page.reload();

  const screenshotDir = process.env.DESKTOP_SMOKE_OUTPUT_DIR ?? testInfo.outputPath();
  await mkdir(screenshotDir, { recursive: true });

  await expect(page.locator(".gmail-shell")).toBeVisible();
  await expect(page.locator(".gmail-rail")).toBeVisible();
  await expect(page.locator(".inbox-bar")).toBeVisible();
  await expect(page.locator(".msg-list .msg")).toHaveCount(5);
  await expect(page.locator(".qs-mobile-header")).toBeHidden();
  await expect(page.locator(".mobile-bottom-nav")).toBeHidden();
  const desktopWidth = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    content: document.documentElement.scrollWidth,
    shell: document.querySelector<HTMLElement>(".gmail-shell")?.getBoundingClientRect().width ?? 0,
    rail: document.querySelector<HTMLElement>(".gmail-rail")?.getBoundingClientRect().width ?? 0,
  }));
  expect(desktopWidth.viewport).toBe(1280);
  expect(desktopWidth.content).toBeLessThanOrEqual(1280);
  expect(desktopWidth.shell).toBe(1280);
  expect(desktopWidth.rail).toBeGreaterThan(180);
  await page.screenshot({ path: `${screenshotDir}/inbox.png`, fullPage: true });

  await page.locator(`[data-msg-id="${SEEDED_MAILS[0]}"] .msg-link`).click();
  const reader = page.locator(".inbox-pane-reader");
  await expect(reader).toBeVisible();
  await expect(page.locator(".msg-list .msg")).toHaveCount(5);
  await expect(page.locator(".msg.is-active")).toHaveCount(1);
  await page.screenshot({ path: `${screenshotDir}/reader.png`, fullPage: true });
  await page.keyboard.press("Escape");
  await expect(reader.getByRole("heading", { name: "Select a message to read" })).toBeVisible();
  await resetSeededMail(page);

  await page.getByRole("button", { name: "Compose" }).click();
  const compose = page.getByRole("dialog", { name: "New message" });
  await expect(compose).toBeVisible();
  for (const label of ["From", "To", "Subject", "Message"]) {
    await expect(compose.getByLabel(label, { exact: true })).toBeVisible();
  }
  await page.screenshot({ path: `${screenshotDir}/compose.png`, fullPage: true });
  await compose.getByRole("button", { name: "Close" }).click();
  await expect(compose).toHaveCount(0);

  await page.getByRole("link", { name: "Contacts", exact: true }).click();
  await expect(page.locator(".page-head h1")).toHaveText("Contacts VIP, Templates & Calendar");
  await expect(page.locator("form").first()).toBeVisible();
  await expect(page.getByPlaceholder("Email address")).toBeVisible();
  await expect(page.locator("form").first().getByRole("button", { name: "Save" })).toBeVisible();
  await expect(page.getByRole("button", { name: /add contact/i })).toBeHidden();
  await expect(page.locator(".mobile-bottom-nav")).toBeHidden();
  await page.screenshot({ path: `${screenshotDir}/contacts.png`, fullPage: true });

  await page.locator(".console-nav").getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(page.locator("main")).toBeVisible();
  await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(1280);
  await expect(page.locator(".mobile-bottom-nav")).toBeHidden();
  await page.screenshot({ path: `${screenshotDir}/settings.png`, fullPage: true });
});
