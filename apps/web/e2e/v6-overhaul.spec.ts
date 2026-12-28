import { expect, test } from "@playwright/test";
import { resetSeededMail } from "./fixtures";

/*
 * MailVault v6 ("Vault Atelier") verification tests:
 *  - Desktop scope pill + 56px app rail preserve filters across folder/domain switches.
 *  - Mobile 1-tap Mailbox Switcher BottomSheet + above-the-fold mobile reader layout.
 *  - BYOC multi-domain switching, Command Palette (⌘K), and contextual 402 EntitlementErrorBanner.
 *  - Public landing v2: one column, one primary action, temp card, no offset shadows, no .webp.
 */

test("desktop: scope pill preserves domain scope across folder switches", async ({ page }) => {
  await page.goto("/#/inbox");
  await resetSeededMail(page);
  await page.reload();

  // Layout A: the mailbox scope lives in the pill above the list, not in a rail section.
  const pill = page.locator(".mbx-switch-pill");
  await expect(pill).toBeVisible();
  await pill.click();
  const pop = page.locator(".mbx-switch-pop");
  await expect(pop).toBeVisible();
  await pop.getByRole("button", { name: /demo\.example/ }).click();
  await expect(page).toHaveURL(/#\/inbox\?.*domain=/);
  const domainParam = new URLSearchParams(page.url().split("?")[1] ?? "").get("domain");
  expect(domainParam).toBeTruthy();

  // Switching to Starred on the app rail preserves the active domain parameter.
  await page.locator(".app-rail").getByRole("link", { name: /^Starred/ }).click();
  await expect(page).toHaveURL(new RegExp(`domain=${domainParam}`));
  await expect(page).toHaveURL(/view=starred/);

  // Switching back to All mailboxes preserves view=starred.
  await pill.click();
  await page.locator(".mbx-switch-pop").getByRole("button", { name: /^All mailboxes/ }).click();
  await expect(page).toHaveURL(/view=starred/);
  await expect(page).not.toHaveURL(/domain=/);

  // The app rail is a fixed 56px icon column — always visible, nothing to collapse.
  const railBox = await page.locator(".app-rail").boundingBox();
  expect(railBox, "app rail must be visible").toBeTruthy();
  expect(railBox!.width).toBeGreaterThanOrEqual(48);
  expect(railBox!.width).toBeLessThanOrEqual(80);
});

test("desktop: public landing is one calm column with one primary action and the temp card", async ({
  page,
}) => {
  await page.route("**/api/saas/session", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        authenticated: false,
        authMode: "unauthenticated",
        saasRegistrationOpen: true,
        googleOAuthEnabled: true,
        cloudflareOAuthEnabled: true,
        user: null,
        workspace: null,
        byoc: null,
      }),
    }),
  );

  await page.goto("/#/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.locator('img[src*=".webp"]')).toHaveCount(0);

  // One primary action in the hero, pointing at registration.
  const heroCta = page.locator(".lp-hero .lp-btn");
  await expect(heroCta).toHaveCount(1);
  await expect(heroCta).toHaveAttribute("href", /register/);

  // The tempmail card sits under the hero; six feature rows; four plans in the strip.
  await expect(page.getByTestId("temp-card")).toBeVisible();
  await expect(page.locator(".lp-feats li")).toHaveCount(6);
  await expect(page.locator(".lp-price")).toHaveCount(4);

  // Calm skin: no offset shadows on the landing's own blocks.
  const shadows = await page
    .locator(".lp-btn, .lp-price, .lp-feats li, .tm-card")
    .evaluateAll((els) => els.map((el) => getComputedStyle(el).boxShadow));
  for (const s of shadows) expect(s).toBe("none");

  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth + 1);
});

test("desktop: BYOC workspace supports multi-domain switching, command palette, and 402 upgrade paywall", async ({
  page,
}) => {
  await page.route("**/api/saas/session", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        authenticated: true,
        authMode: "saas-session",
        saasRegistrationOpen: true,
        controlPlaneOnly: true,
        user: {
          id: "u1",
          email: "founder@acme.io",
          displayName: "Founder",
          emailVerified: true,
          hasPassword: true,
        },
        workspace: {
          id: "w1",
          slug: "acme",
          name: "Acme Corp",
          plan: "FREE",
          effectivePlan: "FREE",
          role: "owner",
          mode: "BYOC",
        },
        workspaces: [
          { id: "w1", slug: "acme", name: "Acme Corp", role: "owner", plan: "FREE", effectivePlan: "FREE", mode: "BYOC", active: true },
        ],
        byoc: {
          connected: true,
          cfAccountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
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
          lastVerifiedAt: "2026-12-19T00:00:00.000Z",
        },
      }),
    }),
  );

  await page.route("**/api/saas/cloudflare/domains", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items: [
          { id: "bd1", cfZoneId: "z1", name: "acme.io", mailStatus: "READY", sendingStatus: "ENABLED", primaryAlias: "hello@acme.io", customDomain: "mail.acme.io", isPrimary: true, accentColor: null, displayLabel: null },
          { id: "bd2", cfZoneId: "z2", name: "studio.dev", mailStatus: "READY", sendingStatus: "ENABLED", primaryAlias: "hi@studio.dev", customDomain: "mail.studio.dev", isPrimary: false, accentColor: null, displayLabel: null },
        ],
      }),
    }),
  );

  await page.route("**/api/saas/mailbox/aliases", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items: [
          { address: "hello@acme.io", label: "Primary", status: "ACTIVE", createdAt: "2026-12-01T00:00:00Z" },
          { address: "hi@studio.dev", label: "Studio", status: "ACTIVE", createdAt: "2026-12-02T00:00:00Z" },
        ],
        primaryDomain: "acme.io",
        domains: ["acme.io", "studio.dev"],
      }),
    }),
  );

  const requestedDomains: string[] = [];
  await page.route("**/api/saas/mailbox/messages**", (route) => {
    const url = new URL(route.request().url());
    const dom = url.searchParams.get("domain") || "";
    requestedDomains.push(dom);
    if (url.pathname.endsWith("/messages/bm1")) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: "bm1",
          sender: "billing@stripe.com",
          senderName: "Stripe",
          recipient: "hello@acme.io",
          mailboxDomain: "acme.io",
          subject: "December invoice",
          preview: "Paid invoice",
          textBody: "Your December invoice is paid.",
          htmlBody: "<p>Your December invoice is paid.</p>",
          otpCode: null,
          direction: "IN",
          authVerdict: "PASS",
          authResults: { spf: "pass", dkim: "pass", dmarc: "pass", raw: null },
          hasAttachments: false,
          attachments: [],
          thread: [],
          isRead: true,
          starred: false,
          archived: false,
          trashed: false,
          isSpam: false,
          receivedAt: "2026-12-19T01:00:00.000Z",
        }),
      });
    }
    const allItems = [
      {
        id: "bm1",
        sender: "billing@stripe.com",
        senderName: "Stripe",
        recipient: "hello@acme.io",
        mailboxDomain: "acme.io",
        subject: "December invoice",
        preview: "Paid invoice",
        otpCode: null,
        hasAttachments: false,
        isRead: false,
        starred: false,
        archived: false,
        trashed: false,
        isSpam: false,
        direction: "IN",
        receivedAt: "2026-12-19T01:00:00.000Z",
      },
      {
        id: "bm2",
        sender: "hello@figma.com",
        senderName: "Figma",
        recipient: "hi@studio.dev",
        mailboxDomain: "studio.dev",
        subject: "Design handoff ready",
        preview: "Open file",
        otpCode: null,
        hasAttachments: false,
        isRead: false,
        starred: false,
        archived: false,
        trashed: false,
        isSpam: false,
        direction: "IN",
        receivedAt: "2026-12-19T00:30:00.000Z",
      },
    ];
    const items = dom ? allItems.filter((i) => i.mailboxDomain === dom) : allItems;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items,
        nextCursor: null,
        counts: { inbox: 2, unread: 2, starred: 0, sent: 0, archived: 0, spam: 0, trash: 0 },
        mailboxes: [
          { domain: "acme.io", mailStatus: "READY", sendingStatus: "ENABLED", primaryAlias: "hello@acme.io", customDomain: "mail.acme.io", accentColor: null, displayLabel: null, total: 1, unread: 1 },
          { domain: "studio.dev", mailStatus: "READY", sendingStatus: "ENABLED", primaryAlias: "hi@studio.dev", customDomain: "mail.studio.dev", accentColor: null, displayLabel: null, total: 1, unread: 1 },
        ],
        aliasCounts: [
          { address: "hello@acme.io", unread: 1 },
          { address: "hi@studio.dev", unread: 1 },
        ],
        meta: {
          primaryDomain: "acme.io",
          primaryAlias: "hello@acme.io",
          customDomain: "mail.acme.io",
          workersDevUrl: "https://mail-vault.acme.workers.dev",
          nodeUrl: "https://mail.acme.io",
          domains: ["acme.io", "studio.dev"],
          canSend: true,
        },
      }),
    });
  });

  await page.route("**/api/saas/mailbox/messages/bm1/assignment", (route) =>
    route.fulfill({
      status: 402,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "FEATURE_NOT_IN_PLAN",
          message: "Shared inbox requires TEAM plan.",
          details: { feature: "sharedInbox", currentPlan: "FREE", requiredPlan: "TEAM" },
        },
      }),
    }),
  );

  await page.route("**/api/saas/mailbox/messages/bm1/notes", (route) =>
    route.fulfill({
      status: 402,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "FEATURE_NOT_IN_PLAN",
          message: "Shared inbox requires TEAM plan.",
          details: { feature: "sharedInbox", currentPlan: "FREE", requiredPlan: "TEAM" },
        },
      }),
    }),
  );

  await page.goto("/#/inbox");
  await expect(page.getByText("December invoice")).toBeVisible();
  await expect(page.getByText("Design handoff ready")).toBeVisible();

  // Switch to studio.dev via the scope pill.
  await page.locator(".mbx-switch-pill").click();
  await page.locator(".mbx-switch-pop").getByRole("button", { name: /studio\.dev/ }).click();
  await expect(page).toHaveURL(/domain=studio\.dev/);
  await expect(page.getByText("Design handoff ready")).toBeVisible();
  // The list may paint from the all-mailboxes answer first; the scoped fetch follows.
  await expect.poll(() => requestedDomains).toContain("studio.dev");

  // Command palette (⌘K / Ctrl+K) is enabled in BYOC mode too.
  await page.keyboard.press("Control+k");
  await expect(page.locator(".palette")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".palette")).toHaveCount(0);

  // Switch back to All mailboxes, open bm1, trigger Team/Shared Inbox, and verify contextual 402 upgrade banner links to TEAM checkout.
  await page.locator(".mbx-switch-pill").click();
  await page.locator(".mbx-switch-pop").getByRole("button", { name: /^All mailboxes/ }).click();
  await page.getByText("December invoice").first().click();
  await expect(page.locator(".reader-subject")).toContainText("December invoice");
  await page.locator(".byoc-reader-bar").getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: /Team/i }).click();
  const upgradeLink = page.locator('a[href*="/settings/billing?plan=TEAM"]').first();
  await expect(upgradeLink).toBeVisible();
});

test("phone: 1-tap mailbox switcher sheet works and reader body begins above the fold @mobile", async ({
  page,
}) => {
  await page.goto("/#/inbox");
  await resetSeededMail(page);
  await page.reload();

  // 1-tap Active Mailbox Switcher Pill opens BottomSheet on mobile.
  const switcherPill = page.locator(".mbx-switch-pill");
  await expect(switcherPill).toBeVisible();
  await switcherPill.click();
  const sheet = page.locator(".sheet-panel");
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: /demo\.example/ }).click();
  await expect(page).toHaveURL(/domain=/);
  await expect(sheet).toHaveCount(0);

  // Open a message and assert the slim mobile reader puts email content cleanly above the fold.
  await page.locator(".msg").first().click();
  await expect(page.locator(".mail-body, .email-frame").first()).toBeVisible();
  const bodyBox = await page.locator(".mail-body, .email-frame").first().boundingBox();
  expect(bodyBox, "message body must be measurable on mobile").toBeTruthy();
  expect(bodyBox!.y, "message body must start in upper half of phone viewport").toBeLessThan(430);

  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth + 1);
});
