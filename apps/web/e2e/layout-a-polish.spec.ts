import { expect, test, type Page } from "@playwright/test";

/*
 * Layout A polish: the pieces the polish pass added or reshaped, held in place.
 *
 * - The BYOC mailbox renders on the same list header and hairline rows as the owner inbox.
 * - The g-prefixed go-to shortcuts move between folders and keep the list's scope.
 * - The phone list header carries the account avatar and its menu.
 * - The composer's header is quiet, and Send is the one lemon primary with the delay picker
 *   attached to it and a real disabled state until the letter can go.
 *
 * The BYOC suite answers the control-plane endpoints from the page, so it needs no
 * Cloudflare account: the session says BYOC, and the mailbox API returns a fixed list.
 */

const ISO = (d: string) => new Date(d).toISOString();

const BYOC = {
  session: {
    authenticated: true,
    authMode: "saas-session",
    saasRegistrationOpen: true,
    controlPlaneOnly: true,
    user: { id: "u1", email: "founder@acme.io", displayName: "Founder", emailVerified: true, hasPassword: true },
    workspace: { id: "w1", slug: "acme", name: "Acme Corp", plan: "FREE", effectivePlan: "FREE", role: "owner", mode: "BYOC" },
    workspaces: [{ id: "w1", slug: "acme", name: "Acme Corp", role: "owner", plan: "FREE", effectivePlan: "FREE", mode: "BYOC", active: true }],
    byoc: {
      connected: true,
      cfAccountId: "a".repeat(32),
      cfAccountName: "Acme Cloud",
      storageMode: "MANAGED",
      hasStoredToken: true,
      tokenHint: "cf_...99",
      status: "CONNECTED",
      d1DatabaseId: "d1-acme",
      workerName: "mail-vault",
      customDomain: "mail.acme.io",
      workersDevUrl: "https://mail-vault.acme.workers.dev",
      primaryDomain: "acme.io",
      primaryAlias: "hello@acme.io",
      capabilities: [],
      zones: [
        { id: "z1", name: "acme.io", status: "active", type: "full" },
        { id: "z2", name: "studio.dev", status: "active", type: "full" },
      ],
      lastVerifiedAt: ISO("2026-12-19T00:00:00Z"),
    },
  },
  domains: {
    items: [
      { id: "bd1", cfZoneId: "z1", name: "acme.io", mailStatus: "READY", sendingStatus: "ENABLED", primaryAlias: "hello@acme.io", customDomain: "mail.acme.io", isPrimary: true, accentColor: null, displayLabel: null },
      { id: "bd2", cfZoneId: "z2", name: "studio.dev", mailStatus: "READY", sendingStatus: "ENABLED", primaryAlias: "hi@studio.dev", customDomain: "mail.studio.dev", isPrimary: false, accentColor: null, displayLabel: null },
    ],
  },
  aliases: {
    items: [
      { address: "hello@acme.io", label: "Primary", status: "ACTIVE", createdAt: ISO("2026-12-01T00:00:00Z") },
      { address: "hi@studio.dev", label: "Studio", status: "ACTIVE", createdAt: ISO("2026-12-02T00:00:00Z") },
    ],
    primaryDomain: "acme.io",
    domains: ["acme.io", "studio.dev"],
  },
  mailboxes: [
    { domain: "acme.io", mailStatus: "READY", sendingStatus: "ENABLED", primaryAlias: "hello@acme.io", customDomain: "mail.acme.io", accentColor: null, displayLabel: null, total: 2, unread: 1 },
    { domain: "studio.dev", mailStatus: "READY", sendingStatus: "ENABLED", primaryAlias: "hi@studio.dev", customDomain: "mail.studio.dev", accentColor: null, displayLabel: null, total: 1, unread: 1 },
  ],
  aliasCounts: [
    { address: "hello@acme.io", unread: 1 },
    { address: "hi@studio.dev", unread: 1 },
  ],
  counts: { inbox: 3, unread: 2, starred: 0, sent: 0, archived: 0, spam: 0, trash: 0 },
  meta: {
    primaryDomain: "acme.io",
    primaryAlias: "hello@acme.io",
    customDomain: "mail.acme.io",
    workersDevUrl: "https://mail-vault.acme.workers.dev",
    nodeUrl: "https://mail.acme.io",
    domains: ["acme.io", "studio.dev"],
    canSend: true,
  },
};

const BYOC_ITEMS = [
  { id: "bm1", sender: "billing@stripe.com", senderName: "Stripe", recipient: "hello@acme.io", mailboxDomain: "acme.io", subject: "December invoice", preview: "Paid invoice", otpCode: null, hasAttachments: false, isRead: false, starred: false, archived: false, trashed: false, isSpam: false, direction: "IN", receivedAt: ISO("2026-12-19T01:00:00Z") },
  { id: "bm2", sender: "hello@figma.com", senderName: "Figma", recipient: "hi@studio.dev", mailboxDomain: "studio.dev", subject: "Design handoff ready", preview: "Open file", otpCode: null, hasAttachments: false, isRead: false, starred: false, archived: false, trashed: false, isSpam: false, direction: "IN", receivedAt: ISO("2026-12-19T00:30:00Z") },
  { id: "bm3", sender: "noreply@github.com", senderName: "GitHub", recipient: "hello@acme.io", mailboxDomain: "acme.io", subject: "[acme/app] PR #12 merged", preview: "Merged into main", otpCode: null, hasAttachments: false, isRead: true, starred: false, archived: false, trashed: false, isSpam: false, direction: "IN", receivedAt: ISO("2026-12-18T08:00:00Z") },
];

async function mockByoc(page: Page) {
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/saas/session", (r) => r.fulfill(json(BYOC.session)));
  await page.route("**/api/saas/cloudflare/domains", (r) => r.fulfill(json(BYOC.domains)));
  await page.route("**/api/saas/mailbox/aliases", (r) => r.fulfill(json(BYOC.aliases)));
  await page.route("**/api/saas/mailbox/counters**", (r) =>
    r.fulfill(json({ counts: BYOC.counts, mailboxes: BYOC.mailboxes, aliasCounts: BYOC.aliasCounts })),
  );
  await page.route("**/api/saas/mailbox/messages**", (r) => {
    const path = new URL(r.request().url()).pathname;
    if (/\/messages\/bm\d\//.test(path)) return r.fulfill(json({ ok: true, items: [] }));
    if (/\/messages\/bm1$/.test(path)) {
      return r.fulfill(
        json({
          ...BYOC_ITEMS[0],
          isRead: true,
          textBody: "Your December invoice is paid.",
          htmlBody: "<p>Your December invoice is paid.</p>",
          authVerdict: "PASS",
          authResults: { spf: "pass", dkim: "pass", dmarc: "pass", raw: null },
          attachments: [],
          thread: [],
        }),
      );
    }
    return r.fulfill(
      json({ items: BYOC_ITEMS, nextCursor: null, counts: BYOC.counts, mailboxes: BYOC.mailboxes, aliasCounts: BYOC.aliasCounts, meta: BYOC.meta }),
    );
  });
}

test.describe("BYOC mailbox on the Layout A list", () => {
  test("desktop: the BYOC list has the shared header and hairline owner rows", async ({ page }) => {
    await mockByoc(page);
    await page.goto("/#/inbox");

    const head = page.locator(".list-head");
    await expect(head).toBeVisible();
    await expect(head.locator(".list-title")).toHaveText("Inbox");
    await expect(head.locator(".list-search input")).toBeVisible();
    await expect(head.getByRole("button", { name: /Active mailbox/ })).toBeVisible();

    const rows = page.locator(".msg");
    await expect(rows).toHaveCount(3);
    await expect(rows.first()).toContainText("Stripe");
    await expect(rows.first()).toContainText("December invoice");
    // The avatar is the select toggle, named for the row it selects.
    await expect(rows.first().getByRole("button", { name: "Select December invoice" })).toBeVisible();
    // No idle "tick to select" card and no bulk bar until something is selected.
    await expect(page.locator(".bulkbar")).toHaveCount(0);

    // Rows are separated by hairlines, not framed cards with offset shadows.
    const shadow = await rows.first().evaluate((el) => getComputedStyle(el).boxShadow);
    expect(shadow === "none" || !/\d+px \d+px 0px/.test(shadow)).toBeTruthy();
  });

  test("desktop: g s in BYOC keeps the BYOC folder vocabulary", async ({ page }) => {
    await mockByoc(page);
    await page.goto("/#/inbox");
    await expect(page.locator(".msg").first()).toBeVisible();
    await page.locator("body").click({ position: { x: 5, y: 5 } });
    await page.keyboard.press("g");
    await page.keyboard.press("s");
    await expect(page).toHaveURL(/folder=starred/);
  });
});

test.describe("go-to shortcuts", () => {
  test("desktop: g i / g s / g t / g a / g , move between folders", async ({ page }) => {
    await page.goto("/#/inbox");
    await expect(page.locator(".msg").first()).toBeVisible();
    // Start from a neutral spot: shortcuts are ignored while a field has focus.
    await page.locator("body").click({ position: { x: 5, y: 5 } });

    const go = async (key: string) => {
      await page.keyboard.press("g");
      await page.keyboard.press(key);
    };

    await go("s");
    await expect(page).toHaveURL(/view=starred/);
    await go("t");
    await expect(page).toHaveURL(/view=sent/);
    await go("a");
    await expect(page).toHaveURL(/view=archived/);
    await go("i");
    await expect(page).toHaveURL(/#\/inbox$/);
    await go(",");
    await expect(page).toHaveURL(/#\/settings/);
  });

  test("desktop: the ? sheet lists the go-to group and opens without a ring on its close button", async ({ page }) => {
    await page.goto("/#/inbox");
    await expect(page.locator(".msg").first()).toBeVisible();
    await page.locator("body").click({ position: { x: 5, y: 5 } });
    await page.keyboard.press("?");
    const sheet = page.getByRole("dialog", { name: "The keyboard" });
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText("Go to");
    // The dialog itself takes focus, so the ✕ is not wearing a focus ring on open.
    const focusIsDialog = await sheet.evaluate((el) => document.activeElement === el);
    expect(focusIsDialog).toBeTruthy();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
  });

  test("desktop: g does nothing while typing in the search field", async ({ page }) => {
    await page.goto("/#/inbox");
    const search = page.locator("[data-mail-search]");
    await search.click();
    await page.keyboard.type("gs");
    await expect(search).toHaveValue("gs");
    await expect(page).not.toHaveURL(/view=starred/);
  });
});

test("phone: the list header carries the account avatar and its menu @mobile", async ({ page }) => {
  await page.goto("/#/inbox");
  const avatar = page.locator(".list-head .list-head-avatar-btn");
  await expect(avatar).toBeVisible();
  await avatar.click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem").first()).toBeVisible();
});

test.describe("composer send control", () => {
  test("desktop: quiet header, lemon Send with an attached delay picker and a real disabled state", async ({ page }) => {
    await page.goto("/#/inbox");
    await page.getByRole("button", { name: "Compose" }).click();
    const dialog = page.getByRole("dialog", { name: "New message" });
    await expect(dialog).toBeVisible();

    // The header is a hairline strip, not a lemon block; its controls are named.
    const head = dialog.locator(".compose-win-head");
    const headBg = await head.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(headBg).not.toBe("rgb(255, 225, 77)");
    for (const name of ["Minimize", "Expand", "Close"]) {
      await expect(head.getByRole("button", { name, exact: true })).toBeVisible();
    }

    const send = dialog.getByRole("button", { name: "Send" });
    await expect(send).toHaveClass(/\bprimary\b/);
    await expect(send).toBeDisabled();
    // Disabled reads as unavailable (flat, no lemon), not as a faded lemon.
    const disabledBg = await send.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(disabledBg).not.toBe("rgb(255, 225, 77)");

    // The delay picker sits immediately before Send, in the same group.
    const group = dialog.locator(".send-group");
    await expect(group.locator("select")).toHaveAccessibleName("Send timing");
    const order = await group.evaluate((el) => Array.from(el.children).map((c) => c.tagName));
    expect(order).toEqual(["SELECT", "BUTTON"]);

    await dialog.getByLabel("To", { exact: true }).fill("someone@example.com");
    await dialog.getByLabel("Subject", { exact: true }).fill("Hello");
    await dialog.getByLabel("Message", { exact: true }).fill("Just checking the button.");
    await expect(send).toBeEnabled();
    // The fill eases in over the button's colour transition.
    await expect.poll(() => send.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(255, 225, 77)");

    await head.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  });
});
