import { expect, test } from "@playwright/test";
import { resetSeededMail } from "./fixtures";

/*
 * One domain, one mailbox. Mail for several domains used to land in one undifferentiated
 * list, so "where is my code" meant reading every row. These assert the contract rather
 * than a realistic count: the dashboard names the mailbox that has mail, and the inbox can
 * be narrowed to it and back.
 */
test("workspace rail presents the domain with mail as its own mailbox", async ({ page }) => {
  await page.goto("/#/");
  await resetSeededMail(page);
  await page.reload();

  const rail = page.locator(".rail-mailboxes");
  const entry = rail.getByRole("button", { name: /demo\.example/ });
  await expect(entry).toBeVisible();
  await expect(entry.locator(".mbx-count")).toHaveText("2");

  await entry.click();
  await expect(page).toHaveURL(/#\/inbox\?domain=/);
  await expect(page.locator(".msg-list .msg")).toHaveCount(5);
  await expect(entry).toHaveClass(/active/);
});

test("the rail narrows the inbox to one mailbox and back", async ({ page }) => {
  await page.goto("/#/inbox");
  const rail = page.locator(".rail-mailboxes");
  // A mailbox is a place, so it is offered where places are chosen — not beside the search
  // box, where it read as one more filter over the same list.
  await expect(rail.getByRole("button", { name: /^All mailboxes/ })).toHaveCount(1);
  await expect(rail.getByRole("button", { name: /^All mailboxes/ })).toHaveClass(/active/);

  await rail.getByRole("button", { name: /demo\.example/ }).click();
  await expect(page).toHaveURL(/#\/inbox\?domain=/);
  await expect(page.locator(".msg-list .msg")).toHaveCount(5);
  await expect(rail.getByRole("button", { name: /demo\.example/ })).toHaveClass(/active/);

  await rail.getByRole("button", { name: /^All mailboxes/ }).click();
  await expect(page).toHaveURL(/#\/inbox$/);
  await expect(rail.getByRole("button", { name: /^All mailboxes/ })).toHaveClass(/active/);
});

test("phone: an open tab reaches the live hub and refetches when nudged @mobile", async ({ page }) => {
  const sockets: string[] = [];
  page.on("websocket", (ws) => sockets.push(ws.url()));

  await page.goto("/#/inbox");
  await expect
    .poll(() => sockets.filter((u) => u.endsWith("/api/live")).length, "the app should hold one socket to the hub")
    .toBeGreaterThan(0);

  /*
   * A recorded socket attempt is not a connection — the first version of this test passed
   * while the handshake was failing, because the browser logs the attempt either way. So
   * complete a real handshake from the page and wait for the hub's first frame.
   */
  const handshake = await page.evaluate(
    () =>
      new Promise<{ opened: boolean; first: string | null }>((resolve) => {
        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        const ws = new WebSocket(`${proto}//${location.host}/api/live`);
        const done = (opened: boolean, first: string | null) => {
          try {
            ws.close();
          } catch {
            /* already gone */
          }
          resolve({ opened, first });
        };
        ws.onopen = () => {};
        ws.onmessage = (ev) => done(true, String(ev.data));
        ws.onerror = () => done(false, null);
        setTimeout(() => done(false, null), 5000);
      }),
  );
  expect(handshake.opened, "the hub must accept an authenticated upgrade").toBe(true);
  expect(JSON.parse(handshake.first ?? "{}").type).toBe("hello");

  // The nudge carries no data, so the visible effect is a refetch through the normal
  // authenticated route — the same one the Refresh button uses.
  const refetch = page.waitForResponse((r) => r.url().includes("/api/messages"));
  await page.evaluate(() => window.dispatchEvent(new Event("mailvault:new-mail")));
  await refetch;
  await expect(page.locator(".msg")).toHaveCount(5);
});

test("phone: the inbox controls stay compact so mail starts near the top @mobile", async ({ page }) => {
  await page.goto("/#/inbox");
  await expect(page.locator(".qs-mobile-header:visible, .inbox-bar:visible").first()).toBeVisible();
  const filterRow = page
    .locator(
      '.qs-mobile-chips:visible, .cat-tabs:visible, [role="tablist"][aria-label="Inbox stream filters"]:visible, [role="tablist"][aria-label="Bộ lọc luồng hộp thư"]:visible',
    )
    .first();
  await expect(filterRow).toBeVisible();
  const top = await page.locator(".msg").first().boundingBox();
  expect(top, "first message row must be measurable").toBeTruthy();
  // The active inbox header, filters, and day separator stay compact on a phone.
  expect(Math.round(top!.y)).toBeLessThan(260);
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth + 1);
  await page.screenshot({ path: "e2e-screens/inbox-mailbox.png", fullPage: true });
});
