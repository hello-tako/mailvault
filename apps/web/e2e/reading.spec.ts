import { expect, test } from "@playwright/test";
import { openFold } from "./fixtures";

/*
 * What the reading view puts where. The redesign's promise is that a message is read before it
 * is audited: the body and any code it holds come first, and the panels that explain the mail —
 * where its links go, how the sender was checked, how a send was delivered — fold, and are the
 * owner's choice to start open.
 *
 * These are geometry contracts on purpose. A panel moved above the body still renders, still
 * passes a "is it visible" test, and quietly breaks the only reason the screen has an order.
 */
const CODED = "00000000-0000-4000-8000-0000000000m1";
const STRESS = "00000000-0000-4000-8000-0000000000m5";

test("phone: a long subject, hidden images and routine AI details leave the first HTML line visible @mobile", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("mailvault-lang", "vi"));
  await page.route(`**/api/messages/${STRESS}*`, async route => {
    const source = await route.fetch();
    await route.fulfill({ json: {
      ...await source.json(),
      subject: "[hello-tako/mailvault] Run failed: CI – main (505a45c)",
      headerFrom: "hello-tako <notifications@github.com>",
      envelopeFrom: "notifications@github.com",
      headerTo: "hello-tako/mailvault <mailvault@noreply.github.com>",
      extractedCodes: [], verificationLinks: [], codeCount: 0, linkCount: 0, primaryCode: null,
      aiDecision: { category: "updates", phishingProb: 0.29, urgencyLabel: "normal", needsReply: false },
      htmlBody: `<table width="600"><tr><td>
        <img width="120" height="110" alt="">
        <h2 style="margin:0">[hello-tako/mailvault] CI workflow run</h2>
        <p>CI · main · 505a45c</p><strong>Run failed</strong>
        <p>1 job failed. Check the build log for details.</p>
      </td></tr></table>`,
    } });
  });
  await page.goto(`/#/messages/${STRESS}`);
  const frame = page.frameLocator("iframe.email-frame");
  const firstLine = frame.getByText("[hello-tako/mailvault] CI workflow run");
  await expect(firstLine).toBeVisible();
  await expect(frame.locator("img")).toBeHidden();
  await expect(page.locator(".reader-ai-strip")).toHaveJSProperty("open", false);
  await page.evaluate(() => document.fonts.ready);
  for (const [width, height] of [[320, 568], [390, 844], [412, 915]] as const) {
    await page.setViewportSize({ width, height });
    const line = (await firstLine.boundingBox())!;
    expect(line.y).toBeLessThan(height / 2);
    expect(line.y + line.height).toBeLessThan((await page.locator(".reader-mobile-dock").boundingBox())!.y);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    await page.screenshot({ path: testInfo.outputPath(`reader-${width}.png`), scale: "css" });
    console.log(`reader ${width}×${height}, first line at ${Math.round(line.y)}px`);
  }
});

test("a message opens on its body, with the code above it and the links folded", async ({ page }) => {
  await page.goto(`/#/messages/${STRESS}`);
  const body = await page.locator("iframe.email-frame").boundingBox();
  const links = await page.locator(".fold > summary", { hasText: "Verification links" }).boundingBox();
  expect(body && links, "body and links panel must be measurable").toBeTruthy();
  expect(body!.y, "the message itself comes before what explains it").toBeLessThan(links!.y);

  await expect(page.locator(".link-card").first()).toBeHidden();
  await openFold(page, "Verification links");
  await expect(page.locator(".link-card")).toHaveCount(4);
});

test("a code is never folded and never below the body", async ({ page }) => {
  // This seeded message has no stored body at all — the point is that the code still arrives
  // above whatever stands in for the body, and that the empty body says so instead of
  // painting a blank frame.
  await page.goto(`/#/messages/${CODED}`);
  const code = await page.locator(".code-card").boundingBox();
  const body = await page.locator(".mail-body").boundingBox();
  expect(code && body, "code and body must be measurable").toBeTruthy();
  expect(code!.y, "the code is above the body it belongs to").toBeLessThan(body!.y);
  await expect(page.locator(".code-card .code")).toContainText("55905149");
  await expect(page.getByText("This message has no readable body")).toBeVisible();
});

test("Settings decides whether the detail panels start open", async ({ page }) => {
  const group = page.getByRole("group", { name: "Message details" });
  await page.goto("/#/settings");
  await group.getByRole("button", { name: "Keep them open" }).click();

  await page.goto(`/#/messages/${STRESS}`);
  await expect(page.locator(".link-card")).toHaveCount(4);
});
