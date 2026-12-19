import { expect, test } from "@playwright/test";

test("mobile setup keeps actions clear and requires a DNS decision per domain @mobile", async ({ page }, testInfo) => {
  const zones = ["acme.test", "long-subdomain-for-a-mobile-mailbox.example.test"].map((name, i) => ({
    id: "zone-" + i, name, status: "active", type: "full",
  }));
  const session = {
    authenticated: true, authMode: "saas-session", controlPlaneOnly: true,
    user: { id: "u", email: "owner@example.test", emailVerified: true },
    workspace: { id: "ws", slug: "demo", name: "Demo", role: "owner", plan: "FREE", mode: "BYOC" },
    workspaces: [],
    byoc: { connected: false, storageMode: "MANAGED", hasStoredToken: false, zones: [], capabilities: [] },
  };
  const calls: unknown[] = [];
  const finish = Promise.withResolvers<void>();
  await page.addInitScript(() => localStorage.setItem("mailvault-lang", "vi"));
  await page.route("**/api/saas/session", route => route.fulfill({ json: session }));
  await page.route("**/api/saas/cloudflare/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/guide")) return route.fulfill({ json: { accountPermissions: [], zonePermissions: [] } });
    if (path.endsWith("/connect")) {
      Object.assign(session.byoc, { connected: true, hasStoredToken: true, cfAccountId: "acct", cfAccountName: "Acme", zones });
      return route.fulfill({ json: session.byoc });
    }
    if (path.endsWith("/preflight")) {
      const { zoneId, customHostname } = request.postDataJSON();
      const domain = zones.find(zone => zone.id === zoneId)!.name;
      return route.fulfill({ json: {
        zoneId, domain, customHostname, eligible: true, spfRecords: [], sendingDmarcIssues: [],
        foreignCatchAll: domain !== "acme.test", foreignMx: [],
        customDomainConflicts: domain === "acme.test" ? [] : [{ id: "rec", type: "A", name: customHostname, content: "192.0.2.1" }],
      } });
    }
    if (path.endsWith("/express-setup")) {
      calls.push(request.postDataJSON());
      await finish.promise;
      return route.fulfill({ json: {
        status: "SUCCEEDED", deploymentId: "dep", storageMode: "MANAGED", primaryAlias: "hello@" + zones[1]!.name,
        oneTimeAccessKey: "mock-key", steps: [], resources: {}, durationMs: 1200,
      } });
    }
    if (request.method() === "GET") return route.fulfill({ json: { items: [] } });
    calls.push(request.url());
    return route.abort();
  });
  const capture = async (name: string) => {
    await expect(page.locator(".wizard-card h1")).toHaveCount(1);
    await expect(page.locator(".wizard-mobile-summary")).toBeVisible();
    await expect(page.locator(".wizard-rail")).toBeHidden();
    await expect(page.locator(".wizard-topo")).toHaveCount(0);
    await page.evaluate(() => document.fonts.ready);
    expect(await page.locator(".wizard-shell").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath(name + ".png"), scale: "css" });
  };
  await page.goto("/#/onboarding");
  const action = page.locator(".wizard-actions .wizard-cta");
  await expect(action).toHaveText("Xác minh và tiếp tục");
  await expect(action).toBeInViewport({ ratio: 1 });
  await expect(page.locator(".wizard-template")).toBeHidden();
  await capture("account");
  await page.locator("#wizard-cf-token").fill("test-only-placeholder-token");
  await action.click();
  await expect(page.locator("#wizard-zone")).toBeVisible();
  await expect(action).toBeEnabled();
  await capture("mailbox");
  await page.getByRole("button", { name: /Quay lại/ }).click();
  await expect(page.locator(".wizard-token-form")).toHaveCount(0);
  await expect(page.locator(".wizard-card .primary")).toHaveCount(1);
  await action.click();
  await page.locator("#wizard-local-part").fill("bad address");
  await expect(action).toBeDisabled();
  await page.locator("#wizard-local-part").fill("hello");
  await expect(action).toBeEnabled();
  await page.setViewportSize({ width: 320, height: 640 });
  const picker = page.locator("#wizard-zone");
  const mx = page.getByRole("checkbox", { name: /MX/ });
  const replaceDns = page.getByRole("checkbox", { name: /Thay thế bản ghi DNS hiện có/ });
  await picker.selectOption("zone-1");
  await expect(mx).toBeVisible();
  await expect(action).toBeDisabled();
  await capture("conflict");
  await mx.check();
  await expect(action).toBeDisabled();
  await replaceDns.check();
  await expect(action).toBeEnabled();
  await picker.selectOption("zone-0");
  await expect(mx).toHaveCount(0);
  await picker.selectOption("zone-1");
  await expect(mx).not.toBeChecked();
  await expect(replaceDns).not.toBeChecked();
  await expect(action).toBeDisabled();
  await mx.check();
  await replaceDns.check();
  await action.click();
  await expect(page.locator("h1")).toHaveText("Đang triển khai");
  await capture("deploy");
  finish.resolve();
  await expect(page.locator(".celebrate-banner")).toBeVisible();
  await expect(page.getByLabel("Khóa truy cập chủ sở hữu", { exact: true })).toHaveAttribute("type", "password");
  await capture("results");
  expect(calls).toEqual([expect.objectContaining({
    allowTakeover: true, allowCustomDomainTakeover: true, attachCustomDomain: true,
    sendTestEmail: false, zoneId: "zone-1",
  })]);
});
