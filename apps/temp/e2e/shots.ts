/**
 * Screenshots of the Tempmail card on the MailVault landing at 1440 and 390, against local
 * servers (see playwright.config.ts): landing band, live inbox with OTP, reader modal,
 * "Đăng ký ở đâu?" (Acceptance Map), way out, QR hand-off.
 *   TEMP_PORT=8790 WEB_PORT=8791 OUT=/path npx tsx e2e/shots.ts
 */
import { chromium, type Browser, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { deliver, discordMail, notionMail } from "./mail";

const TEMP = `http://127.0.0.1:${process.env.TEMP_PORT ?? 8790}`;
const WEB = `http://127.0.0.1:${process.env.WEB_PORT ?? 8791}`;
const OUT = process.env.OUT || "shots";
mkdirSync(OUT, { recursive: true });

const sizes = [
  { name: "1440", width: 1440, height: 900, mobile: false },
  { name: "390", width: 390, height: 844, mobile: true },
];

async function open(b: Browser, s: (typeof sizes)[number], lang = "vi-VN"): Promise<{ p: Page; to: string }> {
  const ctx = await b.newContext({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: 2, isMobile: s.mobile, hasTouch: s.mobile, locale: lang, timezoneId: "Asia/Ho_Chi_Minh" });
  await ctx.route("**/api/saas/session", (r) => r.fulfill({ json: { authenticated: false, authMode: "saas-session", saasRegistrationOpen: true } }));
  const p = await ctx.newPage();
  await p.goto(WEB + "/");
  await p.getByTestId("temp-card").scrollIntoViewIfNeeded();
  await p.getByTestId("temp-address").waitFor({ timeout: 45_000 });
  const to = `${await p.getByTestId("temp-address").textContent()}@${await p.locator("#tm-domain").inputValue()}`;
  return { p, to };
}

async function band(p: Page, file: string) {
  await p.waitForTimeout(400);
  await p.locator("#tempmail").screenshot({ path: `${OUT}/${file}` });
}

const b = await chromium.launch();
try {
  for (const s of sizes) {
    // empty card, as a visitor first sees it
    {
      const { p } = await open(b, s);
      await band(p, `card-empty-${s.name}.png`);
      await p.context().close();
    }
    // live inbox with a link mail and a code mail
    const { p, to } = await open(b, s);
    console.log(s.name, to, await deliver(TEMP, to, discordMail(to)));
    await p.waitForTimeout(300);
    console.log(await deliver(TEMP, to, notionMail(to)));
    await p.getByTestId("temp-otp").first().waitFor();
    await p.waitForTimeout(2300); // no toast
    await band(p, `card-inbox-${s.name}.png`);
    await p.screenshot({ path: `${OUT}/landing-viewport-${s.name}.png` });
    // Acceptance Map
    await p.getByRole("button", { name: "Đăng ký ở đâu?" }).click();
    await p.locator("#tm-where").fill("Discord");
    await p.getByRole("button", { name: "Kiểm tra" }).click();
    await p.getByTestId("temp-where").getByText("discord.com", { exact: false }).waitFor();
    await p.getByTestId("temp-card").screenshot({ path: `${OUT}/card-where-${s.name}.png` });
    await p.getByRole("button", { name: "Đăng ký ở đâu?" }).click();
    // QR (desktop only)
    if (!s.mobile) {
      await p.getByRole("button", { name: "Mở trên điện thoại" }).click();
      await p.getByTestId("temp-qr").locator("svg").waitFor();
      await p.getByTestId("temp-card").screenshot({ path: `${OUT}/card-qr-${s.name}.png` });
      await p.getByRole("button", { name: "Mở trên điện thoại" }).click();
    }
    // way out
    await p.getByRole("button", { name: "Trang web từ chối địa chỉ?" }).click();
    await p.getByTestId("temp-wayout").waitFor();
    await p.getByTestId("temp-card").screenshot({ path: `${OUT}/card-wayout-${s.name}.png` });
    await p.getByRole("button", { name: "Trang web từ chối địa chỉ?" }).click();
    // reader modal
    await p.locator(".tm-row").first().click();
    await p.locator(".tm-frame").waitFor({ timeout: 15_000 });
    await p.waitForTimeout(500);
    await p.screenshot({ path: `${OUT}/reader-${s.name}.png` });
    await p.context().close();
  }
  // full landing page (where the band sits) + EN / JA card
  {
    const { p } = await open(b, sizes[0]!);
    await p.screenshot({ path: `${OUT}/landing-full-1440.png`, fullPage: true });
    await p.context().close();
  }
  for (const [lc, tag] of [["en-US", "en"], ["ja-JP", "ja"]] as const) {
    const { p } = await open(b, sizes[0]!, lc);
    await p.evaluate(() => localStorage.setItem("mailvault-lang", "en"));
    await p.reload();
    await p.getByTestId("temp-card").scrollIntoViewIfNeeded();
    await p.getByTestId("temp-address").waitFor({ timeout: 45_000 });
    await band(p, `card-${tag}-1440.png`);
    await p.context().close();
  }
} finally {
  await b.close();
}
