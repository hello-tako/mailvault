import { expect, test, type Page } from "@playwright/test";

/*
 * Alias Firewall (Tường lửa alias). The seed has shopee-q7m2xk@demo.example, made for
 * shopee.vn, and two held messages from a stranger (deal-hunter.example) in its lane in the
 * Screener. Every test starts from that state: the local D1 survives between runs, so the
 * lane decision, the firewall switch, "made for" and a burn are all put back first.
 */
const AL04 = "00000000-0000-4000-8000-00000000al04";
const ADDRESS = "shopee-q7m2xk@demo.example";
const HELD = "00000000-0000-4000-8000-0000000000f1";

async function resetFirewall(page: Page) {
  await page.evaluate(async (id) => {
    const call = async (path: string, body: unknown, method = "POST") => {
      const res = await fetch(path, {
        method,
        headers: { "content-type": "application/json", "x-mailvault": "1" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status}`);
      return res.json();
    };
    await call(`/api/firewall/aliases/${id}/unburn`, {});
    await call(`/api/firewall/aliases/${id}/senders/undo`, { domain: "deal-hunter.example" });
    await call(`/api/firewall/aliases/${id}`, { enabled: true, madeFor: "shopee.vn" }, "PUT");
  }, AL04);
}

test.beforeEach(async ({ page }) => {
  await page.goto("/#/inbox");
  await resetFirewall(page);
});

test.afterEach(async ({ page }) => {
  await resetFirewall(page);
});

test("a stranger writing to an alias waits in that alias's lane with a leak warning", async ({ page }) => {
  await page.goto("/#/inbox");
  // Held mail is in no list.
  await expect(page.locator(`[data-msg-id="${HELD}"]`)).toHaveCount(0);
  await page.getByRole("tab", { name: /^Screener/ }).click();
  const lane = page.locator(".fw-lane").filter({ hasText: ADDRESS });
  await expect(page.locator(".fw-flag")).toHaveText("May have leaked");
  await expect(lane).toContainText("Made for shopee.vn, but deal-hunter.example is writing to it.");
  await expect(lane.locator(".fw-sender")).toHaveCount(1);
  await expect(lane.locator(".fw-sender")).toContainText("Deal Hunter VN");
  await expect(lane.locator(".fw-sender")).toContainText("2 messages");
  await expect(lane.getByRole("button", { name: /Flash sale 12\.12/ })).toBeVisible();
  // The stranger's mail is not a first-time-sender card.
  await expect(page.locator(".scr-card").filter({ hasText: "Deal Hunter" })).toHaveCount(0);
});

test("Let in here moves the mail to the inbox; Undo puts it back in the lane", async ({ page }) => {
  await page.goto("/#/inbox?tab=screener");
  const lane = page.locator(".fw-lane").filter({ hasText: ADDRESS });
  await lane.getByRole("button", { name: `Let deal-hunter.example in on ${ADDRESS}` }).click();
  const toast = page.locator(".toast");
  await expect(toast).toContainText(`deal-hunter.example can write to ${ADDRESS} now`);
  await expect(page.locator(".fw-lane")).toHaveCount(0);
  await toast.getByRole("button", { name: "Undo" }).click();
  await expect(page.locator(".fw-lane")).toHaveCount(1);
});

test("Trash here sends the stranger's mail to Trash, never deletes it", async ({ page }) => {
  await page.goto("/#/inbox?tab=screener");
  const lane = page.locator(".fw-lane").filter({ hasText: ADDRESS });
  await lane.getByRole("button", { name: `Send mail from deal-hunter.example on ${ADDRESS} to Trash` }).click();
  await expect(page.locator(".fw-lane")).toHaveCount(0);
  const trashed = await page.evaluate(async (id) => (await fetch(`/api/messages/${id}`)).json(), HELD);
  expect(trashed.trashedAt ?? trashed.message?.trashedAt).toBeTruthy();
});

test("the alias page shows the privacy score, who it is for and every site that wrote", async ({ page }) => {
  await page.goto(`/#/settings/addresses/${AL04}`);
  const card = page.locator("section").filter({ has: page.getByRole("heading", { name: "Alias firewall" }) });
  await expect(card.locator(".fw-score-n")).toHaveText("75");
  await expect(card.locator(".fw-level")).toHaveText("Worth a look");
  await expect(card).toContainText("Guarding");
  await expect(card.getByLabel("Made for")).toHaveValue("shopee.vn");
  const rows = card.locator(".fw-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: "shopee.vn" })).toContainText("Made for");
  await expect(rows.filter({ hasText: "deal-hunter.example" })).toContainText("Stranger");

  // A made-for that is not a site is refused with a message.
  await card.getByLabel("Made for").fill("not a domain");
  await card.getByRole("button", { name: "Save" }).click();
  await expect(card.getByRole("alert")).toBeVisible();
});

test("Burn & replace: the old address stops, a new one takes its place, sites to update are listed", async ({ page }) => {
  await page.goto(`/#/settings/addresses/${AL04}`);
  const card = page.locator("section").filter({ has: page.getByRole("heading", { name: "Alias firewall" }) });
  await card.getByRole("button", { name: "Burn & replace" }).click();
  const dialog = page.getByRole("dialog", { name: "Burn this address and get a new one?" });
  await expect(dialog).toContainText("senders get a bounce");
  await dialog.getByRole("button", { name: "Burn & replace" }).click();
  const done = page.getByRole("dialog", { name: "Burned — here is the new address" });
  await expect(done.locator(".fw-newaddr-value")).toHaveText(/^shopee-[a-z0-9]{6}@demo\.example$/);
  const fresh = (await done.locator(".fw-newaddr-value").textContent())!.trim();
  await expect(done.locator(".fw-sites")).toContainText("shopee.vn");
  await done.locator(".fw-sites input").first().check();
  await expect(done).toContainText("All updated");
  await done.getByRole("button", { name: "Done" }).click();
  await expect(card).toContainText("Replaced by");
  await expect(card.getByRole("button", { name: "Restore address" })).toBeVisible();

  // Clean up: forget the replacement (keeps its mail detached) — the old one is restored in afterEach.
  await page.evaluate(async (address) => {
    const list = await (await fetch(`/api/aliases?q=${encodeURIComponent(address)}&view=all`)).json();
    for (const a of list.items) {
      await fetch(`/api/aliases/${a.id}`, {
        method: "DELETE",
        headers: { "content-type": "application/json", "x-mailvault": "1" },
        body: JSON.stringify({ purgeMessages: false }),
      });
    }
  }, fresh);
});

test("phone: the lane fits the screen and its buttons stay reachable @mobile", async ({ page }) => {
  await page.goto("/#/inbox?tab=screener");
  const lane = page.locator(".fw-lane").filter({ hasText: ADDRESS });
  await expect(lane).toBeVisible();
  await expect(lane.getByRole("button", { name: `Let deal-hunter.example in on ${ADDRESS}` })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
