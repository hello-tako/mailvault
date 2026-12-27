import { expect, test } from "@playwright/test";
import { resetSeededMail } from "./fixtures";

/*
 * MailVault v6 ("Vault Atelier") verification tests:
 *  - Desktop rail collapse -> 68px mini-rail stays interactive + preserves filters across folder/domain switches.
 *  - Mobile 1-tap Mailbox Switcher BottomSheet + above-the-fold mobile reader layout.
 *  - BYOC multi-domain switching, Command Palette (⌘K), and contextual 402 EntitlementErrorBanner.
 *  - Public Vault Atelier Landing showcases (zero opaque-white .webp, interactive domain filtering).
 */

test("desktop: mailbox rail preserves domain scope across folder switches and collapses into 68px mini-rail", async ({
  page,
}) => {
  await page.goto("/#/inbox");
  await resetSeededMail(page);
  await page.reload();

  const rail = page.locator(".rail-mailboxes");
  const demoEntry = rail.getByRole("button", { name: /demo\.example/ });
  await expect(demoEntry).toBeVisible();
  await demoEntry.click();
  await expect(page).toHaveURL(/#\/inbox\?domain=/);
  const domainParam = new URLSearchParams(page.url().split("?")[1] ?? "").get("domain");
  expect(domainParam).toBeTruthy();

  // Switching to Starred preserves the active domain parameter.
  await page.locator(".gmail-rail").getByRole("link", { name: /^Starred/ }).click();
  await expect(page).toHaveURL(new RegExp(`domain=${domainParam}`));
  await expect(page).toHaveURL(/view=starred/);

  // Switching back to All Mailboxes preserves view=starred.
  await rail.getByRole("button", { name: /^All mailboxes/ }).click();
  await expect(page).toHaveURL(/view=starred/);
  await expect(page).not.toHaveURL(/domain=/);

  // Collapsing the desktop rail switches to the compact 68px mini-rail (still visible & clickable).
  const collapseBtn = page.locator(".gmail-topbar-left .icon-btn").first();
  await collapseBtn.click();
  await expect(page.locator(".gmail-shell")).toHaveClass(/rail-collapsed/);
  // The shell animates grid-template-columns, so read the rail once the collapse settles.
  await expect
    .poll(async () => (await page.locator(".gmail-rail").boundingBox())?.width ?? Infinity)
    .toBeLessThanOrEqual(80);
  const railBox = await page.locator(".gmail-rail").boundingBox();
  expect(railBox, "collapsed mini-rail must remain visible").toBeTruthy();
  expect(railBox!.width).toBeGreaterThanOrEqual(56);
  expect(railBox!.width).toBeLessThanOrEqual(80);
});

test("desktop: public Vault Atelier landing renders interactive showcase without opaque .webp assets", async ({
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
  await expect(page.locator(".mkt-stage")).toBeVisible();
  await expect(page.locator('img[src*=".webp"]')).toHaveCount(0);

  // Interactive domain filter pills in the hero live workspace preview.
  const omniPill = page.locator(".mkt-stage-domains button", { hasText: "omnipos.tech" });
  await expect(omniPill).toBeVisible();
  await omniPill.click();
  await expect(omniPill).toHaveClass(/is-active/);
  await expect(page.locator(".mkt-stage-list .mkt-msg-row")).toHaveCount(1);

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

  // Switch to studio.dev via the unified rail.
  await page.locator(".rail-mailboxes").getByRole("button", { name: /studio\.dev/ }).click();
  await expect(page).toHaveURL(/domain=studio\.dev/);
  await expect(page.getByText("Design handoff ready")).toBeVisible();
  expect(requestedDomains).toContain("studio.dev");

  // Command palette (⌘K / Ctrl+K) is enabled in BYOC mode too.
  await page.keyboard.press("Control+k");
  await expect(page.locator(".palette")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".palette")).toHaveCount(0);

  // Switch back to All mailboxes, open bm1, trigger Team/Shared Inbox, and verify contextual 402 upgrade banner links to TEAM checkout.
  await page.locator(".rail-mailboxes").getByRole("button", { name: /^All mailboxes/ }).click();
  await page.getByText("December invoice").first().click();
  await expect(page.locator(".reader-subject")).toContainText("December invoice");
  await page.locator(".byoc-reader-bar").getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: /Team/i }).click();
  const upgradeLink = page.locator('a[href*="/console/billing?plan=TEAM"]').first();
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
