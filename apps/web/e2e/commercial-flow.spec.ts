import { expect, test, type Page } from "@playwright/test";
import { SAAS_PLAN_CATALOG } from "@mailvault/shared/constants";

const invoice = {
  id: "inv-dodo", workspaceId: "ws", provider: "dodo", providerRef: "dodo-ref",
  plan: "PRO", amountCents: 900, currency: "USD", status: "PENDING", paymentCode: null,
  checkoutUrl: "https://checkout.dodopayments.com/pay/inv-dodo", qrUrl: null,
  expiresAt: new Date(Date.now() + 300000).toISOString(), paidAt: null, createdAt: new Date().toISOString(),
};

async function billing(page: Page) {
  const workspace = { id: "ws", slug: "new", name: "New workspace", role: "owner", plan: "FREE", mode: "BYOC" };
  const session = {
    authenticated: true, authMode: "saas-session", saasRegistrationOpen: true, controlPlaneOnly: true,
    user: { id: "u", email: "user@example.test", emailVerified: true },
    workspace, workspaces: [{ ...workspace, active: true }],
    byoc: { connected: false, storageMode: "MANAGED", hasStoredToken: false, zones: [], capabilities: [] },
  };
  const status = {
    checkoutReview: false, pendingChange: "", plan: "FREE", effectivePlan: "FREE", provider: "manual",
    status: "ACTIVE", isSelfHostedExempt: false, entitlements: SAAS_PLAN_CATALOG.FREE,
    usage: { seats: 1, domains: 0, aliases: { used: 0, limit: 5 }, sendsToday: 0, aiRequestsToday: 0 },
    providersConfigured: { dodo: true, sepay: false }, invoices: [] as (typeof invoice)[],
  };
  await page.route("**/api/saas/session", route => route.fulfill({ json: session }));
  await page.route("**/api/billing/status", route => route.fulfill({ json: status }));
  await page.route("**/api/billing/plans", route => route.fulfill({ json: { plans: Object.values(SAAS_PLAN_CATALOG) } }));
  return { session, status };
}

test("owner sees domain setup, BYOC resumes at the correct stage", async ({ page }) => {
  const { session, status } = await billing(page);
  session.controlPlaneOnly = false;
  await page.goto("/#/console/billing");
  const action = page.locator(".card").filter({ hasText: "Next step" }).getByRole("link");
  await expect(action).toHaveAttribute("href", "#/console/domains");
  session.controlPlaneOnly = true;
  await page.reload();
  await expect(action).toHaveAttribute("href", "#/onboarding");
  session.byoc.connected = session.byoc.hasStoredToken = true;
  await page.reload();
  await expect(action).toHaveAttribute("href", "#/onboarding?step=2");
  status.usage.domains = 1;
  await page.reload();
  await expect(action).toHaveAttribute("href", "#/console/byoc");
});

test("BYOC member, unverified owner, pending change and review each block setup and checkout", async ({ page }) => {
  const { session, status } = await billing(page);
  session.workspace.role = "member";
  await page.goto("/#/console/billing");
  const blocked = async () => {
    await expect(page.getByText("FREE (ACTIVE)")).toBeVisible();
    await expect(page.getByText("Next step")).toHaveCount(0);
    await expect(page.locator(".billing-cta-group button").first()).toBeDisabled();
  };
  await blocked();
  session.workspace.role = "owner";
  session.user.emailVerified = false;
  await page.reload();
  await expect(page.locator(".verify-strip")).toBeVisible();
  await blocked();
  session.user.emailVerified = true;
  status.pendingChange = "PRO";
  await page.reload();
  await blocked();
  status.pendingChange = "";
  status.checkoutReview = true;
  status.invoices = [invoice];
  await page.reload();
  await expect(page.getByText(/Earlier invoices require review/)).toBeVisible();
  await expect(page.locator('a[href*="dodopayments.com"]')).toHaveCount(0);
  await blocked();
});

test("billing applies pinned quotas, shows disabled zero quota, then downgrades after expiry refresh", async ({ page }) => {
  const { session, status } = await billing(page);
  const pinned = { ...SAAS_PLAN_CATALOG.PRO, sendsPerDayLimit: 301, aiRequestsPerDay: 0 };
  Object.assign(session.workspace, { plan: "PRO", effectivePlan: "PRO" });
  Object.assign(status, {
    plan: "PRO",
    effectivePlan: "PRO",
    provider: "dodo",
    entitlements: pinned,
    usage: {
      seats: 1,
      domains: 1,
      aliases: { used: 2, limit: 50 },
      sendsToday: 0,
      aiRequestsToday: 0,
      testEmailsToday: 0,
      testEmailsLimit: 15,
    },
  });
  await page.goto("/#/console/billing");
  await expect(page.getByText("PRO (ACTIVE)")).toBeVisible();
  await expect(page.getByText(/301 outbound emails\/day/)).toBeVisible();
  await expect(page.getByText("AI requests today")).toBeVisible();
  await expect(page.getByText("Disabled")).toBeVisible();

  Object.assign(status, {
    plan: "PRO",
    effectivePlan: "FREE",
    provider: "manual",
    entitlements: SAAS_PLAN_CATALOG.FREE,
    usage: {
      seats: 1,
      domains: 1,
      aliases: { used: 2, limit: 5 },
      sendsToday: 0,
      aiRequestsToday: 0,
      testEmailsToday: 0,
      testEmailsLimit: 15,
    },
  });
  await page.getByRole("button", { name: "Refresh" }).last().click();
  await expect(page.getByText("FREE (ACTIVE)")).toBeVisible();
  await expect(page.getByText(/301 outbound emails\/day/)).toHaveCount(0);
  await expect(page.getByText("0 / 10 (0%)")).toBeVisible();
});

test("an unknown Dodo return cannot start a sync or a new checkout", async ({ page }) => {
  await billing(page);
  await page.clock.install();
  let writes = 0;
  await page.route("**/api/billing/**", route => {
    if (route.request().method() === "GET") return route.fallback();
    writes++;
    return route.abort();
  });
  await page.goto("/#/console/billing?result=succeeded&invoice=missing");
  await expect(page.getByText(/Invoice not verified for this workspace/)).toBeVisible();
  await page.clock.fastForward(5000);
  await expect(page.getByText("Next step")).toHaveCount(0);
  await expect(page.locator(".billing-cta-group button").first()).toBeDisabled();
  expect(writes).toBe(0);
});

test("Dodo sync stays single-flight until paid, then shows setup for the effective plan", async ({ page }) => {
  const { status } = await billing(page);
  status.invoices = [invoice];
  await page.clock.install();
  const gate = Promise.withResolvers<void>();
  let syncCalls = 0;
  await page.route("**/api/billing/invoices/inv-dodo/sync", async route => {
    syncCalls++;
    await gate.promise;
    status.invoices = [{ ...invoice, status: "PAID" }];
    status.plan = status.effectivePlan = "PRO";
    status.provider = "dodo";
    status.entitlements = SAAS_PLAN_CATALOG.PRO;
    await route.fulfill({ json: status.invoices[0] });
  });
  await page.goto("/#/console/billing?invoice=inv-dodo&result=succeeded");
  await expect(page.getByText(/Payment is still processing/)).toBeVisible();
  await expect(page.getByText("Next step")).toHaveCount(0);
  await expect(page.locator('a[href*="dodopayments.com"]')).toHaveCount(0);
  await page.clock.fastForward(2600);
  await expect.poll(() => syncCalls).toBe(1);
  await page.clock.fastForward(5000);
  await expect(page.getByRole("button", { name: "Sync status" })).toBeDisabled();
  gate.resolve();
  await expect(page.getByText(/Payment confirmed/)).toBeVisible();
  await expect(page.getByText("PRO (ACTIVE)")).toBeVisible();
  await expect(page.getByText("Next step")).toBeVisible();
  await page.clock.fastForward(5000);
  expect(syncCalls).toBe(1);
});

test("onboarding requires preflight and limits welcome consent to one recipient", async ({ page }) => {
  const { session } = await billing(page);
  const zone = { id: "zone-1", name: "acme.test", status: "active", type: "full" };
  Object.assign(session.byoc, { connected: true, cfAccountId: "acct-1", hasStoredToken: true, zones: [zone] });
  const writes: string[] = [];
  await page.route("**/api/saas/cloudflare/**", route => {
    const request = route.request();
    if (request.url().endsWith("/preflight")) return route.fulfill({ status: 204 });
    if (request.method() === "GET") return route.fulfill({ json: { items: [] } });
    writes.push(request.url());
    return route.abort();
  });
  const preflight = page.waitForResponse("**/api/saas/cloudflare/preflight");
  await page.goto("/#/onboarding?step=2");
  await preflight;
  const welcome = page.getByRole("checkbox", { name: /Send a welcome email/ });
  const deploy = page.locator(".wizard-actions .wizard-cta");
  await expect(deploy).toBeDisabled();
  await expect(welcome).toHaveAccessibleName(/hello@acme\.test/);
  await expect(welcome).not.toBeChecked();
  await welcome.check();
  await page.locator("#wizard-local-part").fill("Alice");
  await expect(welcome).toHaveAccessibleName(/alice@acme\.test/);
  await expect(welcome).not.toBeChecked();
  await expect(deploy).toBeDisabled();
  expect(writes).toEqual([]);
});

async function wizard(page: Page) {
  const { session } = await billing(page);
  const zone = { id: "zone-1", name: "acme.test", status: "active", type: "full" };
  Object.assign(session.byoc, { connected: true, cfAccountId: "acct-1", hasStoredToken: true, zones: [zone] });
  const dns = {
    zoneId: zone.id, domain: zone.name, customHostname: "mail.acme.test", eligible: true,
    foreignCatchAll: false, foreignMx: [], customDomainConflicts: [], spfRecords: [], sendingDmarcIssues: [],
  };
  const unexpected: string[] = [];
  await page.route("**/api/saas/cloudflare/**", route => {
    const request = route.request();
    if (request.url().endsWith("/preflight")) return route.fulfill({ json: dns });
    if (request.method() === "GET") return route.fulfill({ json: { items: [] } });
    unexpected.push(request.url());
    return route.abort();
  });
  const deploy = page.getByRole("button", { name: /Auto-Deploy Infrastructure/ });
  const welcome = page.getByRole("checkbox", { name: /Send a welcome email/ });
  return { session, dns, deploy, welcome, unexpected };
}

test("onboarding rejects a mismatched domain or missing catch-all status before deployment", async ({ page }) => {
  const { dns, deploy, unexpected } = await wizard(page);
  const error = page.getByText(/Could not confirm DNS for this domain/);
  dns.domain = "other.test";
  await page.goto("/#/onboarding?step=2");
  await expect(error).toBeVisible();
  await expect(deploy).toBeDisabled();
  Object.assign(dns, { domain: "acme.test", foreignCatchAll: undefined });
  await page.reload();
  await expect(error).toBeVisible();
  await expect(deploy).toBeDisabled();
  dns.foreignCatchAll = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(deploy).toBeEnabled();
  expect(unexpected).toEqual([]);
});

test("verified members and unverified owners cannot deploy or opt into a welcome email", async ({ page }) => {
  const { session, dns, deploy, welcome, unexpected } = await wizard(page);
  dns.foreignCatchAll = true;
  const takeover = page.getByRole("checkbox", { name: /Allow replacing existing MX/ });
  for (const role of ["member", "owner"]) {
    session.workspace.role = role;
    session.user.emailVerified = role === "member";
    if (role === "member") await page.goto("/#/onboarding?step=2");
    else await page.reload();
    await expect(takeover).toBeDisabled();
    await expect(deploy).toBeDisabled();
    await expect(welcome).toHaveCount(0);
  }
  expect(unexpected).toEqual([]);
});

test("verified admin approvals apply to a single retry and the owner key remains masked", async ({ page }) => {
  const { session, deploy, welcome, unexpected } = await wizard(page);
  session.workspace.role = "admin";
  const domain = {
    id: "domain", status: "blocked", label: "Hostname", detail: "Conflicting DNS", errorCode: "CLOUDFLARE_API",
    remediation: { action: "retry_with_takeover", takeoverField: "allowCustomDomainTakeover", label: "Replace hostname DNS" },
  };
  const routing = {
    id: "routing", status: "blocked", label: "Routing", detail: "Existing MX", errorCode: "MX_CONFLICT",
    remediation: { action: "retry_with_takeover", takeoverField: "allowTakeover", label: "Replace routing MX" },
  };
  const sending = {
    id: "sending", status: "blocked", label: "Sending", detail: "DMARC conflict", errorCode: "DMARC_CONFLICT",
    remediation: { action: "heal_dmarc", label: "Repair DMARC" },
  };
  const calls: unknown[] = [];
  const replies = [
    { done: true, status: "PARTIAL", steps: [domain, routing, sending], oneTimeAccessKey: "mock-key" },
    { done: false, status: "RUNNING", steps: [domain, sending] },
    { done: true, status: "PARTIAL", steps: [domain, sending] },
    { done: true, status: "PARTIAL", steps: [sending] },
    { done: true, status: "SUCCEEDED", steps: [{ ...sending, status: "ok" }] },
  ];
  await page.route("**/api/saas/cloudflare/express-setup", route => {
    calls.push(route.request().postDataJSON());
    return route.fulfill({ json: { deploymentId: "dep-1", status: "RUNNING", steps: [] } });
  });
  await page.route("**/api/saas/cloudflare/deployments/dep-1/step", route => {
    calls.push(route.request().postDataJSON());
    const reply = replies.shift();
    return reply ? route.fulfill({ json: { id: "dep-1", ...reply } }) : route.abort();
  });
  await page.goto("/#/onboarding?step=2");
  await welcome.check();
  await deploy.click();
  const key = page.getByLabel("Owner Access Key", { exact: true });
  await expect(key).toHaveAttribute("type", "password");
  await expect(key).toHaveValue("mock-key");
  const back = page.getByRole("button", { name: "Back to Step 3" });
  await back.click();
  await expect(page.locator(".pipeline-remediate button")).toHaveCount(2);
  await page.getByRole("button", { name: "Replace routing MX" }).click();
  await back.click();
  await page.getByRole("button", { name: "Replace hostname DNS" }).click();
  await page.getByRole("button", { name: "Retry step", exact: true }).click();
  await expect(page.locator(".celebrate-banner")).toBeVisible();
  await expect(key).toHaveValue("mock-key");
  const none = { allowTakeover: false, allowCustomDomainTakeover: false };
  expect(calls).toEqual([
    expect.objectContaining({ ...none, sendTestEmail: true, zoneId: "zone-1" }), none,
    { ...none, retryStepId: "routing", allowTakeover: true }, none,
    { ...none, retryStepId: "domain", allowCustomDomainTakeover: true },
    { ...none, retryStepId: "sending" },
  ]);
  expect(unexpected).toEqual([]);
});
