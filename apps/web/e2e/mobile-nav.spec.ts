import { expect, test, type Page } from "@playwright/test";

/*
 * Phone navigation (< 900px): one bottom tab bar — Inbox · Search · Compose · Addresses · More —
 * in place of the desktop rail, so every section is one or two taps away on a phone. The header
 * names the section you are in. Full-screen views (a message, the composer) take the whole
 * screen with their own back, and the bar steps aside.
 *
 * Also held here: the list pager under the Important/Other/OTP tabs speaks for the tab, never
 * for the whole inbox ("1–50 / 2070" under five important messages was the bug).
 */

test.use({ viewport: { width: 390, height: 844 } });

const bar = (page: Page) => page.getByRole("navigation", { name: "Mobile navigation" });

test("phone nav: tab bar reaches every section and the header names it @mobile", async ({ page }) => {
  await page.goto("/#/inbox");
  await expect(page.locator(".msg").first()).toBeVisible();
  const nav = bar(page);
  await expect(nav).toBeVisible();
  await expect(page.locator(".app-rail")).toHaveCount(0);

  // Inbox is current, with its unread badge in the name.
  const inbox = nav.getByRole("link", { name: /^Inbox/ });
  await expect(inbox).toHaveAttribute("aria-current", "page");
  await expect(inbox).toHaveAccessibleName(/^Inbox \(\d+\)$/);

  // The bar is a hairline strip at the very bottom, not a framed pill.
  const style = await page.locator(".tabbar").evaluate((el) => {
    const cs = getComputedStyle(el);
    return { top: cs.borderTopWidth, left: cs.borderLeftWidth, shadow: cs.boxShadow, bottom: el.getBoundingClientRect().bottom };
  });
  expect(style.top).toBe("1px");
  expect(style.left).toBe("0px");
  expect(style.shadow).toBe("none");
  expect(style.bottom).toBeGreaterThanOrEqual(842);

  // The list never hides its last row under the bar.
  const pad = await page.locator(".app-main").evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom));
  expect(pad).toBeGreaterThanOrEqual(56);

  // More → Sent: the folder opens, the header says so, More is the current tab.
  await nav.getByRole("button", { name: "More" }).click();
  const more = page.getByRole("dialog", { name: "More" });
  await expect(more).toBeVisible();
  for (const name of ["Starred", "Snoozed", "Sent", "Archive", "Trash", "Contacts", "Settings"]) {
    await expect(more.getByRole("button", { name: new RegExp(`^${name}`) }).first()).toBeVisible();
  }
  await expect(more.getByRole("radiogroup", { name: "Appearance" })).toBeVisible();
  await expect(more.getByRole("button", { name: "All mailboxes" })).toBeVisible();
  await more.getByRole("button", { name: /^Sent/ }).click();
  await expect(more).toHaveCount(0);
  await expect(page).toHaveURL(/view=sent/);
  await expect(page.locator(".list-head").getByRole("heading", { level: 1 })).toHaveText("Sent");
  await expect(nav.getByRole("button", { name: "More" })).toHaveClass(/is-active/);
  await expect(nav.getByRole("link", { name: /^Inbox/ })).not.toHaveAttribute("aria-current", "page");

  // Addresses is its own tab.
  await nav.getByRole("link", { name: "Addresses" }).click();
  await expect(page).toHaveURL(/#\/settings\/addresses/);
  await expect(nav.getByRole("link", { name: "Addresses" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();

  // More → Settings, then back to the inbox through its tab.
  await nav.getByRole("button", { name: "More" }).click();
  await page.getByRole("dialog", { name: "More" }).getByRole("button", { name: /^Settings/ }).click();
  await expect(page).toHaveURL(/#\/settings$/);
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await nav.getByRole("link", { name: /^Inbox/ }).click();
  await expect(page.locator(".list-head").getByRole("heading", { level: 1 })).toHaveText("Inbox");

  // Theme switches from the sheet.
  await nav.getByRole("button", { name: "More" }).click();
  await page.getByRole("dialog", { name: "More" }).getByRole("radio", { name: "Dark" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "graphite");
});

test("phone nav: a message and the composer take the whole screen and keep back navigation @mobile", async ({
  page,
}) => {
  await page.goto("/#/inbox");
  await page.locator(".msg").first().click();
  await expect(page).toHaveURL(/#\/messages\//);
  await expect(page.locator(".tabbar")).toHaveCount(0);
  await page.goBack();
  await expect(page.locator(".msg").first()).toBeVisible();
  await expect(bar(page)).toBeVisible();

  await bar(page).getByRole("button", { name: "Compose" }).click();
  const win = page.getByRole("dialog", { name: "New message" });
  await expect(win).toBeVisible();
  await expect(page.locator(".tabbar")).toHaveCount(0);
});

test("phone nav: no separate search pill or floating compose @mobile", async ({ page }) => {
  await page.goto("/#/inbox");
  await expect(bar(page)).toBeVisible();
  await expect(page.locator(".phone-cmdbar, .mobile-compose-fab:visible")).toHaveCount(0);
  // Exactly one compose control on screen.
  await expect(page.getByRole("button", { name: "Compose", exact: true })).toHaveCount(1);
});

test("phone nav: the BYOC mailbox gets the same bar @mobile", async ({ page }) => {
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const session = {
    authenticated: true,
    authMode: "saas-session",
    saasRegistrationOpen: true,
    controlPlaneOnly: true,
    user: { id: "u1", email: "founder@acme.io", displayName: "Founder", emailVerified: true, hasPassword: true },
    workspace: { id: "w1", slug: "acme", name: "Acme", plan: "FREE", effectivePlan: "FREE", role: "owner", mode: "BYOC" },
    workspaces: [],
    byoc: {
      connected: true,
      cfAccountId: "a".repeat(32),
      storageMode: "MANAGED",
      hasStoredToken: true,
      status: "CONNECTED",
      d1DatabaseId: "d1-acme",
      primaryDomain: "acme.io",
      primaryAlias: "hello@acme.io",
      capabilities: [],
      zones: [],
    },
  };
  const counts = { inbox: 1, unread: 1, starred: 0, sent: 0, archived: 0, spam: 0, trash: 0 };
  const mailboxes = [
    { domain: "acme.io", mailStatus: "READY", sendingStatus: "ENABLED", primaryAlias: "hello@acme.io", total: 1, unread: 1 },
  ];
  const item = {
    id: "bm1", sender: "billing@stripe.com", senderName: "Stripe", recipient: "hello@acme.io", mailboxDomain: "acme.io",
    subject: "December invoice", preview: "Paid", otpCode: null, hasAttachments: false, isRead: false, starred: false,
    archived: false, trashed: false, isSpam: false, direction: "IN", receivedAt: new Date("2026-12-19T01:00:00Z").toISOString(),
  };
  await page.route("**/api/saas/session", (r) => r.fulfill(json(session)));
  await page.route("**/api/saas/cloudflare/domains", (r) => r.fulfill(json({ items: [] })));
  await page.route("**/api/saas/mailbox/aliases", (r) =>
    r.fulfill(json({ items: [{ address: "hello@acme.io", status: "ACTIVE" }], primaryDomain: "acme.io", domains: ["acme.io"] })),
  );
  await page.route("**/api/saas/mailbox/counters**", (r) => r.fulfill(json({ counts, mailboxes, aliasCounts: [] })));
  await page.route("**/api/saas/mailbox/messages**", (r) =>
    r.fulfill(json({ items: [item], nextCursor: null, counts, mailboxes, aliasCounts: [], meta: { canSend: true, domains: ["acme.io"] } })),
  );

  await page.goto("/#/inbox");
  await expect(page.locator(".msg")).toHaveCount(1);
  const nav = bar(page);
  await expect(nav).toBeVisible();
  await expect(nav.getByRole("link", { name: /^Inbox/ })).toHaveAttribute("aria-current", "page");
  await expect(nav.getByRole("link", { name: "Domains" })).toBeVisible();
  await nav.getByRole("button", { name: "More" }).click();
  const more = page.getByRole("dialog", { name: "More" });
  await expect(more.getByRole("button", { name: /^Sent/ })).toBeVisible();
  // BYOC has no owner contacts page.
  await expect(more.getByRole("button", { name: /^Contacts/ })).toHaveCount(0);
  await more.getByRole("button", { name: /^Starred/ }).click();
  await expect(page).toHaveURL(/folder=starred/);
});

test("pager: the Important tab counts its own mail, never the whole inbox @mobile", async ({ page }) => {
  // The seed fits on one page: no pager at all.
  await page.goto("/#/inbox");
  await expect(page.locator(".msg").first()).toBeVisible();
  await expect(page.getByTestId("pager")).toHaveCount(0);

  // Now pretend the inbox holds 2070 messages, so the server says there is an older page.
  await page.route(/\/api\/messages(\?|$)/, async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { items: unknown[]; total: number; nextCursor: string | null };
    await route.fulfill({ response: res, json: { ...body, total: 2070, nextCursor: "older-cursor" } });
  });
  await page.reload();
  await expect(page.locator(".msg").first()).toBeVisible();
  const rows = await page.locator(".msg").count();
  const pager = page.getByTestId("pager");
  await expect(pager).toBeVisible();
  await expect(pager).toContainText(`${rows} on this page`);
  await expect(pager).not.toContainText("2070");
  await expect(pager.getByRole("button", { name: /Older/ })).toBeVisible();
  // Nothing newer than the first page, so no dead "Newer" button.
  await expect(pager.getByRole("button", { name: /Newer/ })).toHaveCount(0);

  // The unsplit inbox does speak for the whole mailbox.
  await page.goto("/#/inbox?tab=all");
  await expect(page.getByTestId("pager")).toContainText("of 2070");
});
