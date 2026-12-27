import { expect, test, type Page } from "@playwright/test";
import { deliver, notionMail, xssMail } from "./mail";

const BASE = "http://127.0.0.1:8790";
const ADMIN = "dev-admin-token-for-local-only-000000";

async function address(page: Page): Promise<string> {
  const loc = page.getByTestId("address");
  await expect(loc).toBeVisible({ timeout: 10_000 });
  return `${await loc.textContent()}@${await page.locator("#dom").inputValue()}`;
}

async function setMode(mode: string | null) {
  await fetch(`${BASE}/admin/settings`, { method: "POST", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: JSON.stringify({ mode_override: mode }) });
}

test("static pages: VI default, EN/JA locales, hreflang + no worker needed", async ({ page }) => {
  for (const [path, lang] of [["/", "vi"], ["/vi/", "vi"], ["/en/", "en"], ["/ja/", "ja"], ["/vi/mail-ao-10-phut/", "vi"], ["/en/privacy/", "en"]] as const) {
    const r = await page.goto(path);
    expect(r?.status()).toBe(200);
    await expect(page.locator("html")).toHaveAttribute("lang", lang);
  }
  await page.goto("/ja/");
  await expect(page.locator('link[rel="alternate"][hreflang="vi"]')).toHaveCount(1);
  expect((await page.request.get("/sitemap.xml")).status()).toBe(200);
  // static OG cards (scripts/og.mjs), one per locale
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute("content", /\/og\/og-ja\.png$/);
  const og = await page.request.get("/og/og-ja.png");
  expect(og.status()).toBe(200);
  expect(og.headers()["content-type"]).toContain("image/png");
});

test("open page → address → mail arrives live → tap OTP → read sanitised message", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
  await page.goto("/vi/");
  const to = await address(page);
  expect(to).toMatch(/^[a-z]+\.[a-z]+\.[0-9a-z]{6}@/);
  await deliver(BASE, to, notionMail(to));
  const chip = page.locator(".mrow .otp").first();
  await expect(chip).toContainText("482 913", { timeout: 8_000 });
  await expect(page.getByTestId("big-otp")).toHaveText("482 913");
  await chip.click();
  await expect(page.locator(".mrow .otp.done")).toHaveCount(1);

  await page.locator(".mrow[data-id]").first().click();
  await expect(page.getByTestId("reader-otp")).toHaveText("482913", { timeout: 10_000 });
  const frame = page.locator(".frame iframe");
  await expect(frame).toHaveAttribute("sandbox", /allow-popups/);
  expect(await frame.getAttribute("sandbox")).not.toMatch(/allow-scripts|allow-same-origin/);
  const srcdoc = (await frame.getAttribute("srcdoc")) || "";
  expect(srcdoc).not.toContain("<script");
  expect(srcdoc).not.toContain("track.example");
  await expect(page.locator(".frame .fh")).toContainText("(2)");
});

test("hostile HTML mail: no dialog, no script, no form in the sandboxed reader", async ({ page }) => {
  const dialogs: string[] = [];
  page.on("dialog", (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await page.goto("/vi/");
  const to = await address(page);
  const res = await deliver(BASE, to, xssMail(to));
  expect(res, res).toMatch(/^2/);
  await page.locator(".mrow[data-id]").first().click({ timeout: 10_000 });
  const frame = page.frameLocator(".frame iframe");
  await expect(frame.locator("body")).toContainText("XSS-E2E", { timeout: 10_000 });
  await expect(frame.locator("script, iframe, form, input, meta[http-equiv=refresh]")).toHaveCount(0);
  await frame.locator("a#js, a").first().click({ trial: true }).catch(() => {});
  await page.waitForTimeout(800);
  expect(dialogs).toEqual([]);
});

test("RED mode → busy page with waitlist; marketing box unticked", async ({ page }) => {
  await setMode("RED");
  try {
    await page.goto("/vi/");
    await expect(page.locator(".clock")).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('input[name="marketing"]')).not.toBeChecked();
  } finally {
    await setMode(null);
  }
});

test("real quota 429 (non-JSON) → busy UI; waitlist kept in localStorage for later", async ({ page }) => {
  await page.routeWebSocket(/\/api\/v1\/inbox\/connect/, (ws) => ws.close());
  await page.route(/\/api\/v1\/(status|waitlist)/, (route) => route.fulfill({ status: 429, contentType: "text/html", body: "Error 1027" }));
  await page.goto("/vi/");
  await expect(page.locator(".clock")).toBeVisible({ timeout: 15_000 });
  await page.fill("#wl-busy", "later@example.com");
  await page.click('form[data-source="busy"] button[type="submit"]');
  await expect.poll(async () => page.evaluate(() => localStorage.getItem("mvt.wl")), { timeout: 15_000 }).toContain("later@example.com");
});
