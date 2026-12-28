import { expect, test, type Page } from "@playwright/test";

/*
 * The Screener (Sàng lọc). The seed holds two first-time senders out of the inbox:
 * Linh Phạm (two messages) and Tokyo Gear Supply (one). Every test starts from that state:
 * the local D1 survives between runs, so any decision an earlier run left behind is undone
 * first, from inside the page where the browser supplies the same-origin CSRF headers.
 */
const LINH = "linh@atelier-k.example";
const TOKYO = "sales@tokyo-gear.example";
const LINH_REV3 = "00000000-0000-4000-8000-0000000000s1";

async function resetScreener(page: Page) {
  await page.evaluate(
    async (senders) => {
      const post = (path: string, body: unknown, method = "POST") =>
        fetch(path, {
          method,
          headers: { "content-type": "application/json", "x-mailvault": "1" },
          body: JSON.stringify(body),
        });
      const on = await post("/api/screener/settings", { enabled: true }, "PUT");
      if (!on.ok) throw new Error(`screener on: ${on.status}`);
      for (const sender of senders) {
        for (const scope of ["address", "domain"]) {
          const res = await post("/api/screener/undo", { sender, scope });
          if (!res.ok) throw new Error(`undo ${sender}: ${res.status}`);
        }
      }
    },
    [LINH, TOKYO],
  );
}

test.beforeEach(async ({ page }) => {
  await page.goto("/#/inbox");
  await resetScreener(page);
});

test("first-time senders wait in the Screener, not in the inbox", async ({ page }) => {
  await page.reload();
  const tabs = page.getByRole("tablist", { name: "Inbox tabs" });
  const screenerTab = tabs.getByRole("tab", { name: /^Screener/ });
  await expect(screenerTab).toBeVisible();
  // Two first-time senders + one Alias Firewall lane (the seeded leak on shopee-q7m2xk@).
  await expect(screenerTab.locator(".list-tab-count")).toHaveText("3");
  // Held mail is not in Important (or anywhere else in the list).
  await expect(page.locator(`[data-msg-id="${LINH_REV3}"]`)).toHaveCount(0);

  await screenerTab.click();
  await expect(page).toHaveURL(/tab=screener/);
  const cards = page.locator(".scr-card");
  await expect(cards).toHaveCount(2);
  const linh = cards.filter({ hasText: "Linh Phạm" });
  await expect(linh).toContainText(LINH);
  await expect(linh).toContainText("2 messages");
  await expect(linh.getByRole("button", { name: /Bản vẽ khung máy CNC/ })).toBeVisible();
  await expect(cards.filter({ hasText: "Tokyo Gear Supply" })).toContainText("1 message");
});

test("Let in moves the sender's mail to the inbox; Undo puts it back", async ({ page }) => {
  await page.goto("/#/inbox?tab=screener");
  const linh = page.locator(".scr-card").filter({ hasText: "Linh Phạm" });
  await linh.getByRole("button", { name: "Let in" }).click();
  const toast = page.locator(".toast");
  await expect(toast).toContainText("Linh Phạm can reach your inbox now");
  await expect(page.locator(".scr-card")).toHaveCount(1);
  await expect(page.getByRole("tab", { name: /^Screener/ }).locator(".list-tab-count")).toHaveText("2");

  await toast.getByRole("button", { name: "Undo" }).click();
  await expect(page.locator(".scr-card")).toHaveCount(2);

  // Let in for real and find the mail in Important.
  await page.locator(".scr-card").filter({ hasText: "Linh Phạm" }).getByRole("button", { name: "Let in" }).click();
  await expect(page.locator(".scr-card")).toHaveCount(1);
  await page.getByRole("tab", { name: /^Important/ }).click();
  await expect(page.locator(`[data-msg-id="${LINH_REV3}"]`)).toBeVisible();
});

test("Block sends the sender's mail to Trash; the keyboard drives the cards", async ({ page }) => {
  await page.goto("/#/inbox?tab=screener");
  const cards = page.locator(".scr-card");
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toHaveClass(/is-focused/);
  await page.keyboard.press("j");
  await expect(cards.nth(1)).toHaveClass(/is-focused/);
  await expect(cards.nth(1)).toContainText("Tokyo Gear Supply");
  await page.keyboard.press("n");
  await expect(page.locator(".toast")).toContainText("Blocked Tokyo Gear Supply");
  await expect(cards).toHaveCount(1);

  const trashed = await page.evaluate(async () => {
    const res = await fetch("/api/messages?folder=trash&limit=50");
    const body = (await res.json()) as { items: Array<{ subject: string | null }> };
    return body.items.map((m) => m.subject);
  });
  expect(trashed).toContain("見積書の件（治具 x 4）");

  await page.locator(".toast").getByRole("button", { name: "Undo" }).click();
  await expect(cards).toHaveCount(2);
});

test("Settings › Rules & screening lists decisions and takes one back", async ({ page }) => {
  await page.evaluate(async (sender) => {
    await fetch("/api/screener/decide", {
      method: "POST",
      headers: { "content-type": "application/json", "x-mailvault": "1" },
      body: JSON.stringify({ sender, decision: "allow" }),
    });
  }, LINH);
  await page.goto("/#/settings/rules");
  const toggle = page.getByRole("switch", { name: /Screen first-time senders/ });
  await expect(toggle).toBeChecked();
  const card = page.locator(".card").filter({ hasText: "Your decisions" });
  const row = card.locator(".scr-dec").filter({ hasText: LINH });
  await expect(row).toContainText("Let in");
  await row.getByRole("button", { name: "Back to Screener" }).click();
  await expect(card.locator(".scr-notice")).toContainText(`${LINH} is back in the Screener · 2 messages`);
  await expect(card.locator(".scr-dec").filter({ hasText: LINH })).toHaveCount(0);
  await expect(page.locator(".scr-waiting")).toContainText("2 senders waiting");
});

test("@mobile the Screener cards fit a phone and decide with one tap", async ({ page }) => {
  await page.goto("/#/inbox?tab=screener");
  const linh = page.locator(".scr-card").filter({ hasText: "Linh Phạm" });
  await expect(linh).toBeVisible();
  const allow = linh.getByRole("button", { name: "Let in" });
  const block = linh.getByRole("button", { name: "Block" });
  await expect(allow).toBeVisible();
  await expect(block).toBeVisible();
  // Nothing in the card runs off the side of the screen.
  const width = page.viewportSize()?.width ?? 0;
  const box = await linh.boundingBox();
  expect(box && box.x + box.width).toBeLessThanOrEqual(width + 1);
  await allow.click();
  await expect(page.locator(".scr-card")).toHaveCount(1);
  await page.locator(".toast").getByRole("button", { name: "Undo" }).click();
  await expect(page.locator(".scr-card")).toHaveCount(2);
});

test("z takes the last decision back, and every button says whose mail it decides", async ({ page }) => {
  await page.goto("/#/inbox?tab=screener");
  const cards = page.locator(".scr-card");
  await expect(cards).toHaveCount(2);
  const linh = cards.filter({ hasText: "Linh Phạm" });
  await expect(linh.getByRole("button", { name: "Let in: Linh Phạm" })).toBeVisible();
  await expect(linh.getByRole("button", { name: "Block: Linh Phạm" })).toBeVisible();
  await expect(cards.first()).toHaveAttribute("aria-current", "true");
  await expect(cards.first()).toHaveAttribute("tabindex", "0");
  await expect(cards.nth(1)).toHaveAttribute("tabindex", "-1");

  await page.keyboard.press("y");
  await expect(page.locator(".toast")).toBeVisible();
  await expect(cards).toHaveCount(1);
  await page.keyboard.press("z");
  await expect(page.locator(".toast")).toHaveCount(0);
  await expect(cards).toHaveCount(2);
});

test("a failed load says so with Try again inside the banner, and Try again recovers", async ({ page }) => {
  let failNext = true;
  await page.route(/\/api\/screener$/, (route) => {
    if (route.request().method() !== "GET" || !failNext) return route.continue();
    return route.fulfill({ status: 500, contentType: "application/json", body: '{"error":{"code":"internal","message":"Screener unavailable"}}' });
  });
  await page.goto("/#/inbox?tab=screener");
  await page.reload(); // the beforeEach visit already holds a good copy in memory
  const banner = page.locator(".scr-error [role=alert]");
  await expect(banner).toContainText("Screener unavailable");
  const retry = banner.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  // The button sits inside the viewport, not pushed past the right edge.
  const box = (await retry.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  failNext = false;
  await retry.click();
  await expect(page.locator(".scr-card")).toHaveCount(2);
  await expect(banner).toHaveCount(0);
});

test("the Screener switch stays usable when the decision list fails, and never shows its checkbox", async ({ page }) => {
  await page.route(/\/api\/screener\/decisions/, (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: '{"error":{"code":"internal","message":"Decisions unavailable"}}' }),
  );
  await page.goto("/#/settings/rules");
  const toggle = page.getByRole("switch", { name: /Screen first-time senders/ });
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeEnabled();
  // The real checkbox is visually hidden in every state (a global :disabled rule once showed it).
  await expect(toggle).toHaveCSS("opacity", "0");
  const card = page.locator(".card").filter({ hasText: "Your decisions" });
  await expect(card.getByRole("alert")).toContainText("Decisions unavailable");
  await expect(card.getByRole("button", { name: "Try again" })).toBeVisible();
});
