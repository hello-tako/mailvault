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
  const miniRail = page.locator(".gmail-rail");
  await expect(miniRail).toBeVisible();
  await expect(miniRail).toHaveCSS("width", "68px");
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

  let aliasReads = 0;
  page.on("request", req => {
    if (new URL(req.url()).pathname === "/api/saas/mailbox/aliases") aliasReads++;
  });
  await page.route("**/api/saas/mailbox/aliases", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items: [
          { address: "hello@acme.io", label: "Primary", status: "ACTIVE", createdAt: "2026-12-01T00:00:00Z" },
          { address: "hi@studio.dev", label: "Studio", status: "ACTIVE", createdAt: "2026-12-02T00:00:00Z" },
        ],
        total: 3,
        primaryDomain: "acme.io",
        domains: ["acme.io", "studio.dev"],
      }),
    }),
  );

  await page.route("**/api/saas/mailbox/aliases?after=hi%40studio.dev", (route) =>
    route.fulfill({ json: {
      items: [{ address: "team@acme.io", status: "PAUSED", createdAt: "2026-12-03T00:00:00Z" }],
      total: 3, primaryDomain: "acme.io", domains: ["acme.io", "studio.dev"],
    } }),
  );

  const mailboxes = [
    { domain: "acme.io", mailStatus: "READY", sendingStatus: "ENABLED", primaryAlias: "hello@acme.io", customDomain: "mail.acme.io", accentColor: null, displayLabel: null, total: 1, unread: 1 },
    { domain: "studio.dev", mailStatus: "READY", sendingStatus: "DISABLED", primaryAlias: "hi@studio.dev", customDomain: "mail.studio.dev", accentColor: null, displayLabel: null, total: 1, unread: 1 },
  ];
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
        preview: "Untrusted code 165492",
        authVerdict: "SPOOFED",
        otpCode: "165492",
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
    if (url.pathname.endsWith("/messages/bm2")) {
      return route.fulfill({ json: { ...allItems[1], textBody: "Design handoff", attachments: [], thread: [] } });
    }
    const items = dom ? allItems.filter((i) => i.mailboxDomain === dom) : allItems;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items,
        nextCursor: null,
        counts: { inbox: 2, unread: 2, starred: 0, sent: 0, archived: 0, spam: 0, trash: 0 },
        mailboxes,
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

  await page.route("**/api/saas/mailbox/counters", (route) =>
    route.fulfill({ json: { counts: { inbox: 2, unread: 2 }, mailboxes, aliasCounts: [], canSend: true } }),
  );
  await page.goto("/#/inbox");
  await expect(page.getByText("December invoice")).toBeVisible();
  await expect(page.getByText("Design handoff ready")).toBeVisible();

  // Switch to studio.dev via the unified rail.
  await page.locator(".rail-mailboxes").getByRole("button", { name: /studio\.dev/ }).click();
  await expect(page).toHaveURL(/domain=studio\.dev/);
  await expect.poll(() => requestedDomains).toContain("studio.dev");
  await expect(page.getByText("Design handoff ready")).toBeVisible();
  await expect(page.getByText("December invoice")).toHaveCount(0);
  await expect(page.locator(".byoc-msg-row .msg-warn")).toBeVisible();
  await expect(page.locator(".byoc-msg-row")).not.toContainText("165492");
  expect(aliasReads).toBe(1);

  // Command palette (⌘K / Ctrl+K) is enabled in BYOC mode too.
  await page.keyboard.press("Control+k");
  await expect(page.locator(".palette")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".palette")).toHaveCount(0);

  // Switch back to All mailboxes, open bm1, trigger Team/Shared Inbox, and verify contextual 402 upgrade banner links to TEAM checkout.
  await page.locator(".rail-mailboxes").getByRole("button", { name: /^All mailboxes/ }).click();
  await page.getByRole("button", { name: "Domain Aliases", exact: true }).click();
  const aliases = page.getByRole("dialog", { name: "Domain Aliases" });
  await aliases.getByRole("button", { name: /Load more aliases/ }).click();
  await expect(aliases).toContainText("team@acme.io");
  await page.keyboard.press("Escape");
  const refreshed = page.waitForResponse("**/api/saas/mailbox/counters");
  await page.getByText("December invoice").first().click();
  await refreshed;
  expect(aliasReads).toBe(2);
  await expect(page.locator(".reader-subject")).toContainText("December invoice");
  const more = page.locator(".byoc-reader-bar").getByRole("button", { name: "More actions" });
  for (const width of [1024, 412, 390, 375, 320]) {
    await page.setViewportSize({ width, height: 740 });
    await expect(page.locator(".byoc-list-pane")).toBeHidden();
    await expect(more).toBeInViewport({ ratio: 1 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    await more.click({ trial: true });
    if (width < 640) {
      await expect(page.locator(".mobile-bottom-nav")).toBeHidden();
      await expect(page.locator(".gmail-topbar")).toBeHidden();
      await expect(page.locator(".mail-body")).toBeInViewport();
    }
  }
  // The first summary arrives after switching messages and must not replace the second.
  const back = page.locator(".byoc-reader-bar").getByRole("button", { name: "Back to inbox" });
  await page.setViewportSize({ width: 412, height: 740 });
  const mobileMore = page.locator(".byoc-reader-bar").getByRole("button", { name: "More actions" });
  await expect(mobileMore).toBeVisible();
  await mobileMore.click();
  const readerSheet = page.locator(".sheet-panel");
  await expect(readerSheet).toBeVisible();
  const summarize = readerSheet.getByRole("menuitem", { name: "AI Summary", exact: true });
  const firstSummary = "**/api/saas/mailbox/messages/bm1/summarize**";
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/saas/mailbox/messages/*/summarize**", async (route) => {
    const first = route.request().url().includes("/bm1/");
    if (first) await held;
    await route.fulfill({ json: {
      provider: "test", model: "mock",
      data: { summary: first ? "Late invoice summary" : "Current design summary", keyPoints: [], actionItems: [] },
    } });
  });
  await Promise.all([page.waitForRequest(firstSummary), summarize.click()]);
  await back.click();
  await page.getByText("Design handoff ready").first().click();
  await expect(page.locator(".reader-subject")).toContainText("Design handoff ready");
  await mobileMore.click();
  await expect(readerSheet).toBeVisible();
  await expect(summarize).toBeEnabled();
  await summarize.click();
  await expect(page.getByText("Current design summary")).toBeVisible();
  const late = page.waitForResponse(firstSummary);
  release();
  await (await late).finished();
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await expect(page.getByText("Late invoice summary")).toHaveCount(0);
  await expect(page.getByText("Current design summary")).toBeVisible();
  await back.click();
  await expect(page.locator(".byoc-compose")).toBeInViewport();
  await page.locator(".byoc-compose").click();
  const composer = page.locator(".compose-win");
  await expect(composer).toBeInViewport({ ratio: 1 });
  const sender = composer.getByRole("combobox", { name: "From", exact: true });
  await expect(sender).toHaveValue("hello@acme.io");
  await expect(sender.locator("option")).toHaveCount(1);
  await expect(composer.getByLabel("Subject")).toHaveAttribute("maxlength", "500");
  await composer.getByLabel("Subject").fill("Draft after interruption");
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage)
    .some(key => key.startsWith("mailvault-draft:byoc:") && localStorage.getItem(key)?.includes("Draft after interruption")))).toBe(true);
  await page.reload();
  await page.locator(".byoc-compose").click();
  await expect(composer.getByLabel("Subject")).toHaveValue("Draft after interruption");
  await composer.locator(".compose-win-head button[aria-expanded]").last().click();
  await expect(composer).toHaveClass(/is-min/);
  await expect(page.locator(".mobile-bottom-nav").getByRole("link").first()).toBeInViewport();
  await composer.locator(".compose-win-head button").last().click();
  await expect(composer).toHaveCount(0);
  await expect(page.locator(".bulkbar")).toHaveCount(0);
  await page.locator(".byoc-select").first().click();
  await expect(page.locator(".bulkbar")).toBeVisible();
  await page.locator(".byoc-select").first().click();
  await page.getByText("December invoice").first().click();
  const reply = page.locator(".byoc-reader-bar button.primary");
  await reply.click();
  await expect(composer.getByLabel("Subject")).toHaveValue("Re: December invoice");
  await composer.getByLabel("Subject").fill("Draft reply");
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage)
    .some(key => key.includes(":reply:bm1:") && localStorage.getItem(key)?.includes("Draft reply")))).toBe(true);
  await page.reload();
  await reply.click();
  await expect(composer.getByLabel("Subject")).toHaveValue("Draft reply");
  await composer.locator(".compose-win-head button").last().click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await more.click();
  await page.getByRole("menuitem", { name: /Team/i }).click();
  const upgradeLink = page.locator('a[href*="/console/billing?plan=TEAM"]').first();
  await expect(upgradeLink).toBeVisible();
});

test("phone: operator reviews one event with a ticket and no payment override @mobile",async({page})=>{
  await page.setViewportSize({width:320,height:640});
  let decision:unknown;
  await page.route("**/api/billing/review**",async route=>{
    if (route.request().method()==="POST") {
      decision=route.request().postDataJSON();
      return route.fulfill({json:{state:"PENDING"}});
    }
    return route.fulfill({json:{items:decision ? [] : [{
      provider:"dodo",eventId:"event-test",revision:0,amount:899,currency:"USD",expected:900,reason:"UNDERPAID",
      receivedAt:new Date().toISOString(),attempts:0,eventType:"payment.succeeded",invoiceId:"inv-1",status:"PENDING",
    }],next:null,pendingDodo:{invoices:4,workspaces:2,missingExpiry:3,multiple:1}}});
  });
  await page.goto("/#/console/billing");
  await page.getByText(/Payment review · REVIEW/).click();
  await expect(page.getByText(/UNDERPAID/)).toBeVisible();
  const ticket=page.getByLabel("Review ticket ID");
  await ticket.fill("OPS-123");
  await page.getByRole("button",{name:"Close event",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Close event?"});
  await expect(dialog).toContainText("discards the payload");
  await dialog.getByRole("button",{name:"Cancel",exact:true}).click();
  await expect(dialog).toHaveCount(0);
  expect(decision).toBeUndefined();
  await page.getByRole("button",{name:"Recheck",exact:true}).click();
  await expect(page.getByText(/Queued for recheck/)).toBeVisible();
  expect(decision).toEqual({action:"retry",provider:"dodo",eventId:"event-test",revision:0,ticket:"OPS-123"});
  await expect(page.getByText(/UNDERPAID/)).toHaveCount(0);
  await expect(page.getByText("Dodo · PENDING · 4 invoices")).toBeVisible();
  await expect(page.getByText(/3 invoices without valid expiry/)).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);
});

test("phone: pending VietQR survives reload and expires without a second checkout @mobile", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  let expired = false;
  let checkoutReview = false;
  let checkouts = 0;
  await page.route("**/api/billing/checkout", async route => {
    checkouts++;
    await route.fulfill({ status: 409, json: {} });
  });
  await page.route("**/api/billing/status", route => route.fulfill({ json: {
    checkoutReview, plan: "FREE", effectivePlan: "FREE", status: "ACTIVE", provider: "manual",
    entitlements: { seatsLimit: 1, domainsLimit: 1, sendsPerDayLimit: 50, aiRequestsPerDay: 5, aliasesLimit: 5 },
    usage: { seats: 1, domains: 0, sendsToday: 0, aiRequestsToday: 0 },
    providersConfigured: { dodo: true, sepay: true },
    invoices: [{ id: "inv-test", status: "PENDING", provider: "sepay", currency: "VND", amountCents: 229000,
      plan: "PRO", paymentCode: "MV1234567890", qrUrl: "/test-qr.svg", createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + (expired ? -1 : 1) * 60000).toISOString() }],
  }}));
  await page.route("**/test-qr.svg", route => route.fulfill({ contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>' }));
  await page.goto("/#/console/billing");
  const qr = page.getByRole("img", { name: "VietQR MV1234567890" });
  const pay = page.locator(".billing-cta-group button").first();
  await expect(qr).toBeVisible();
  await expect(pay).toBeDisabled();
  await page.reload();
  await expect(qr).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);
  checkoutReview = true;
  await page.reload();
  await expect(page.getByText(/Earlier invoices require review/)).toBeVisible();
  await expect(pay).toBeDisabled();
  await expect(qr).toHaveCount(0);
  checkoutReview = false;
  expired = true;
  await page.reload();
  await expect(pay).toBeEnabled();
  await expect(qr).toHaveCount(0);
  expect(checkouts).toBe(0);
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
  await expect(page.locator(".mail-body .body-tools button")).toHaveCount(0);
  for (const width of [320, 390, 412]) {
    await page.setViewportSize({ width, height: 915 });
    const bodyBox = await page.locator(".mail-body, .email-frame").first().boundingBox();
    expect(bodyBox, `message body must be measurable at ${width}px`).toBeTruthy();
    expect(bodyBox!.y, `message body must start in upper half at ${width}px`).toBeLessThan(430);
    const { scrollWidth, clientWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth + 1);
  }

  // Mobile body controls remain available through the compact More sheet.
  await page.getByRole("button", { name: "More", exact: true }).click();
  await expect(page.locator(".reader-more-item").filter({ hasText: /Show plain|Show HTML/ })).toBeVisible();
  await page.keyboard.press("Escape");
});
