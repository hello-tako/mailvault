import { expect, test } from "@playwright/test";

const viewports = [
  [375, 812],
  [412, 915],
  [768, 1024],
  [1280, 900],
  [1440, 1000],
] as const;

for (const [width, height] of viewports) {
  for (const theme of ["light", "dark"] as const) {
    test(`visual evidence ${width}x${height} ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect(page.locator("main")).toBeVisible();
      await expect(page.locator(".msg-list .msg").first()).toBeVisible();
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
      });
      await page.screenshot({
        path: `test-results/visual-evidence/${theme}-${width}x${height}.png`,
        fullPage: true,
      });
    });
  }
}
