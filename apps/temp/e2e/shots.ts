/**
 * Renders the design states against a local `wrangler dev` (real worker + DO + D1):
 * landing/inbox, message, expiring, expired, busy at 1440 and 390.
 *   BASE=http://127.0.0.1:8790 OUT=/path npx tsx e2e/shots.ts   (or node --experimental-strip-types)
 */
import { chromium, type Browser, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { bankMail, deliver, discordMail, notionMail } from "./mail";

const BASE = process.env.BASE || "http://127.0.0.1:8790";
const OUT = process.env.OUT || "shots";
const ADMIN = "dev-admin-token-for-local-only-000000";
const only = (process.env.ONLY || "").split(",").filter(Boolean);
mkdirSync(OUT, { recursive: true });

const sizes = [
  { name: "1440", width: 1440, height: 900, mobile: false },
  { name: "390", width: 390, height: 844, mobile: true },
];

async function page(b: Browser, s: (typeof sizes)[number]): Promise<Page> {
  const ctx = await b.newContext({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: 1, isMobile: s.mobile, hasTouch: s.mobile, locale: "vi-VN", timezoneId: "Asia/Ho_Chi_Minh" });
  return ctx.newPage();
}

async function address(p: Page): Promise<string> {
  await p.waitForSelector('[data-testid="address"]', { timeout: 15000 });
  const local = await p.textContent('[data-testid="address"]');
  const dom = await p.$eval("#dom", (el) => (el as unknown as { value: string }).value);
  return `${local}@${dom}`;
}

async function createViaRest(ttl: number): Promise<{ token: string; address: string }> {
  const r = await fetch(`${BASE}/api/v1/inboxes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ turnstile: "dev", ttl, lang: "vi" }) });
  if (!r.ok) throw new Error(`create ${r.status} ${await r.text()}`);
  return (await r.json()) as { token: string; address: string };
}

async function setMode(mode: string | null) {
  await fetch(`${BASE}/admin/settings`, { method: "POST", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: JSON.stringify({ mode_override: mode }) });
}

const want = (n: string) => !only.length || only.includes(n);

const b = await chromium.launch();
try {
  for (const s of sizes) {
    if (want("landing") || want("message")) {
      const p = await page(b, s);
      await p.goto(`${BASE}/vi/`);
      const to = await address(p);
      console.log(s.name, "inbox", to, await deliver(BASE, to, discordMail(to)));
      await p.waitForTimeout(300);
      console.log(await deliver(BASE, to, notionMail(to)));
      await p.waitForSelector('[data-testid="big-otp"]', { timeout: 10000 });
      await p.waitForTimeout(2600); // toast fades
      await p.screenshot({ path: `${OUT}/landing-${s.name}.png` });
      await p.screenshot({ path: `${OUT}/landing-full-${s.name}.png`, fullPage: true });
      await p.locator(".panel").screenshot({ path: `${OUT}/inbox-${s.name}.png` });
      if (want("message")) {
        await deliver(BASE, to, bankMail(to));
        await p.waitForTimeout(2600);
        await p.click(".mrow[data-id] >> nth=0"); // Notion (bank row is hidden, not clickable)
        await p.waitForSelector('[data-testid="reader-otp"]', { timeout: 10000 });
        await p.waitForTimeout(600);
        await p.screenshot({ path: `${OUT}/message-${s.name}.png` });
        await p.screenshot({ path: `${OUT}/message-full-${s.name}.png`, fullPage: true });
      }
      await p.context().close();
    }
    if (want("expiring")) {
      const { token, address: to } = await createViaRest(100);
      const p = await page(b, s);
      await p.goto(`${BASE}/vi/#t=${token}`);
      await p.waitForSelector(".banner", { timeout: 15000 });
      await deliver(BASE, to, notionMail(to));
      await p.waitForSelector(".otp", { timeout: 10000 });
      await p.click(".otp");
      await p.waitForTimeout(2600);
      await p.screenshot({ path: `${OUT}/expiring-${s.name}.png` });
      await p.context().close();
    }
    if (want("expired")) {
      const { token, address: to } = await createViaRest(5);
      const p = await page(b, s);
      await p.goto(`${BASE}/vi/#t=${token}`);
      await p.waitForSelector('[data-testid="address"]', { timeout: 15000 });
      await deliver(BASE, to, discordMail(to));
      await p.waitForSelector(".stamp", { timeout: 15000 });
      await p.waitForTimeout(2600);
      await p.screenshot({ path: `${OUT}/expired-${s.name}.png` });
      await p.context().close();
    }
    if (want("busy")) {
      await setMode("RED");
      const p = await page(b, s);
      await p.goto(`${BASE}/vi/`);
      await p.waitForSelector(".clock", { timeout: 15000 });
      await p.waitForTimeout(400);
      await p.screenshot({ path: `${OUT}/busy-${s.name}.png` });
      await p.context().close();
      await setMode(null);
    }
  }
} finally {
  await setMode(null);
  await b.close();
}
console.log("shots done →", OUT);
