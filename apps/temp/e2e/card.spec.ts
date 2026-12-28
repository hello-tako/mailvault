import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { deliver, discordMail, notionMail, xssMail } from "./mail";

/** Tempmail card on the MailVault landing ↔ temp API (cross-origin, like production). */
const TEMP = `http://127.0.0.1:${process.env.TEMP_PORT ?? 8790}`;

// The local main worker runs with a dev auth bypass; a visitor sees the public landing.
const visitor = (context: BrowserContext) =>
  context.route("**/api/saas/session", (r) =>
    r.fulfill({ json: { authenticated: false, authMode: "saas-session", saasRegistrationOpen: true, googleOAuthEnabled: false, cloudflareOAuthEnabled: false, emailSendingAvailable: true } }),
  );
test.beforeEach(async ({ context }) => visitor(context));

async function openCard(page: Page): Promise<string> {
  await page.goto("/");
  const card = page.getByTestId("temp-card");
  await card.scrollIntoViewIfNeeded();
  const local = page.getByTestId("temp-address");
  await expect(local).toBeVisible({ timeout: 20_000 });
  return `${await local.textContent()}@${await page.locator("#tm-domain").inputValue()}`;
}

test("landing card: sealed address → live mail decrypted in the browser → one-tap OTP → sandboxed reader", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
  const to = await openCard(page);
  expect(to).toMatch(/^[a-z]+\.[a-z]+\.[0-9a-z]{6}@(cskh\.dev|mailpop\.test)$/);
  await expect(page.getByTestId("temp-sealed")).toBeVisible();
  expect(await deliver(TEMP, to, notionMail(to))).toMatch(/^200/);
  const chip = page.getByTestId("temp-otp").first();
  await expect(chip).toHaveText("482 913", { timeout: 10_000 });
  await chip.click();
  await expect(page.locator(".tm-toast")).toContainText("482913");

  await page.locator(".tm-row").first().click();
  const reader = page.getByTestId("temp-reader");
  await expect(reader).toBeVisible();
  await expect(page.getByTestId("temp-reader-otp")).toHaveText("482913");
  const frame = reader.locator("iframe");
  await expect(frame).toHaveAttribute("sandbox", /allow-popups/, { timeout: 15_000 });
  expect(await frame.getAttribute("sandbox")).not.toMatch(/allow-scripts|allow-same-origin/);
  const srcdoc = (await frame.getAttribute("srcdoc")) || "";
  expect(srcdoc).toContain("482913");
  expect(srcdoc).not.toContain("<script");
  expect(srcdoc).not.toContain("track.example");
  await page.keyboard.press("Escape");
  await expect(reader).toHaveCount(0);
});

test("hostile HTML mail: no dialog, no script, no form in the card reader", async ({ page }) => {
  const dialogs: string[] = [];
  page.on("dialog", (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  const to = await openCard(page);
  await deliver(TEMP, to, xssMail(to));
  await page.locator(".tm-row").first().click({ timeout: 10_000 });
  const frame = page.getByTestId("temp-reader").locator("iframe");
  await expect(frame).toBeVisible({ timeout: 15_000 });
  const srcdoc = (await frame.getAttribute("srcdoc")) || "";
  expect(srcdoc).toContain("XSS-E2E");
  for (const bad of ["<script", "onerror", "onload", "javascript:", "<form", "<iframe", "http-equiv=refresh", "evil.example"]) expect(srcdoc.toLowerCase()).not.toContain(bad);
  await page.waitForTimeout(800);
  expect(dialogs).toEqual([]);
});

test("Acceptance Map: 'Đăng ký ở đâu?' shows which pool domain a site recently delivered to", async ({ page }) => {
  const to = await openCard(page);
  await deliver(TEMP, to, discordMail(to));
  await expect(page.locator(".tm-row")).toHaveCount(1, { timeout: 10_000 });
  await page.waitForTimeout(500); // dev flush of the aggregate counts
  await page.getByRole("button", { name: "Đăng ký ở đâu?" }).click();
  await page.locator("#tm-where").fill("Discord");
  await page.getByRole("button", { name: "Kiểm tra" }).click();
  const where = page.getByTestId("temp-where");
  await expect(where).toContainText("discord.com vừa gửi được mail tới");
  await expect(where).toContainText("trong 6 giờ qua");
  await page.locator("#tm-where").fill("chua-tung-gui");
  await page.getByRole("button", { name: "Kiểm tra" }).click();
  await expect(where).toContainText("Chưa có dữ liệu");
});

test("domain picker + 'Đổi địa chỉ' give a new sealed address", async ({ page }) => {
  const first = await openCard(page);
  const other = first.endsWith("@cskh.dev") ? "mailpop.test" : "cskh.dev";
  await page.locator("#tm-domain").selectOption(other);
  await expect(page.locator("#tm-domain")).toHaveValue(other, { timeout: 10_000 });
  const second = `${await page.getByTestId("temp-address").textContent()}@${other}`;
  expect(second).not.toBe(first);
  await page.getByRole("button", { name: "Đổi địa chỉ" }).click();
  await expect(page.getByTestId("temp-address")).not.toHaveText(second.split("@")[0]!, { timeout: 10_000 });
});

test("way out: site refused → MailVault sign-up (same origin) with the claim ticket", async ({ page }) => {
  await openCard(page);
  await page.getByRole("button", { name: "Trang web từ chối địa chỉ?" }).click();
  const way = page.getByTestId("temp-wayout");
  await expect(way).toBeVisible();
  await page.locator("#tm-site").fill("shopee.vn");
  await way.getByRole("button", { name: /Nhận địa chỉ riêng/ }).click();
  await expect(page).toHaveURL(/#\/register\?src=temp&w=blocked&claim=/, { timeout: 10_000 });
});

test("QR hand-off opens the same sealed inbox on another device", async ({ page, browser }, info) => {
  test.skip(info.project.name === "phone", "the QR button is desktop-only");
  const to = await openCard(page);
  await page.getByRole("button", { name: "Mở trên điện thoại" }).click();
  await expect(page.getByTestId("temp-qr").locator("svg")).toBeVisible();
  const saved = JSON.parse(String(await page.evaluate("localStorage.getItem('mvt.card.v1')")) || "{}") as { token: string; key: string };
  const url = `${new URL(page.url()).origin}/#/?temp=${saved.token}&k=${saved.key}`;
  await deliver(TEMP, to, notionMail(to));
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "vi-VN" });
  await visitor(phoneCtx);
  const phone = await phoneCtx.newPage();
  await phone.goto(url);
  await expect(phone.getByTestId("temp-address")).toHaveText(to.split("@")[0]!, { timeout: 20_000 });
  // the phone decrypts with the key from the fragment; the fragment is gone from the URL
  await expect(phone.getByTestId("temp-otp").first()).toHaveText("482 913", { timeout: 10_000 });
  expect(phone.url()).not.toContain("temp=");
  await phone.context().close();
});

test("responsible-use policy lives on the landing", async ({ page }) => {
  await page.goto("/#/temp-policy");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Tempmail");
  await expect(page.getByText("Không có API công khai không cần khoá", { exact: false })).toBeVisible();
});
