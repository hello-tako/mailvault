import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { SEEDED_ALIAS, SEEDED_ALIAS_ADDRESS } from "./fixtures";

/*
 * Agent & QA inbox, end to end against the local Worker: a key is created in Settings and shown
 * once, a CI namespace is opened with it, a real email goes through the Worker's email handler
 * (→ ingest queue → commit), and `waitForOtp` returns its code while long-polling. Then an agent
 * files a send request and a person approves it in the page.
 *
 * Every message this suite delivers goes to its own namespace, which is ended in `finally`: its
 * mail moves to Trash, so the seeded inbox other suites count stays exactly as it was.
 */

async function ownerFetch<T>(page: Page, path: string, method = "GET", body?: unknown): Promise<T> {
  return page.evaluate(
    async ({ path, method, body }) => {
      const res = await fetch(path, {
        method,
        headers: { "content-type": "application/json", "x-mailvault": "1" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
      return res.json();
    },
    { path, method, body },
  ) as Promise<T>;
}

async function deliverEmail(request: APIRequestContext, to: string, subject: string, text: string) {
  const raw = [
    "From: Acme Login <no-reply@acme-e2e.example>",
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@acme-e2e.example>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    text,
    "",
  ].join("\r\n");
  const q = `from=${encodeURIComponent("no-reply@acme-e2e.example")}&to=${encodeURIComponent(to)}`;
  let res = await request.post(`/cdn-cgi/local/email?${q}`, { data: raw, headers: { "content-type": "message/rfc822" } });
  if (res.status() === 404) res = await request.post(`/cdn-cgi/handler/email?${q}`, { data: raw, headers: { "content-type": "message/rfc822" } });
  expect(res.ok(), `email handler answered ${res.status()}: ${await res.text()}`).toBe(true);
}

test("Settings › agents: create a key, open a CI namespace and waitForOtp on a real email", async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.goto("/#/settings/agents");
  await expect(page.locator(".stg-main").getByRole("heading", { level: 1, name: "Inbox for AI agents & testing" })).toBeVisible();
  await expect(page.getByText("/api/agent/v1/mcp", { exact: false }).first()).toBeVisible();

  const label = `e2e-ci-${Date.now().toString(36)}`;
  await page.getByLabel("Key name").fill(label);
  const aliasBox = page.locator(".agt-check", { hasText: SEEDED_ALIAS_ADDRESS }).locator("input");
  if (!(await aliasBox.isChecked())) await aliasBox.check();
  await page.locator(".agt-check", { hasText: "CI namespaces" }).locator("input").check();
  await page.getByRole("button", { name: "Create key" }).click();
  const secret = page.locator(".agt-secret-val");
  await expect(secret).toBeVisible();
  const token = (await secret.textContent())!.trim();
  expect(token).toMatch(/^mv_agent_[A-Za-z0-9_-]{40,}$/);
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.locator(".agt-table li", { hasText: label })).toBeVisible();
  // The token is never shown again.
  await expect(page.getByText(token)).toHaveCount(0);

  const auth = { authorization: `Bearer ${token}` };
  let ns: { id: string; address: string } | null = null;
  try {
    const nsRes = await request.post("/api/agent/v1/namespaces", { headers: auth, data: { alias: SEEDED_ALIAS_ADDRESS, ttlMinutes: 15 } });
    expect(nsRes.status()).toBe(201);
    ns = (await nsRes.json()) as { id: string; address: string };
    expect(ns.address).toMatch(/^github-x9f2\+run-[a-z0-9]+@demo\.example$/);
    // A key is never a session and a session is never a key.
    expect((await request.get("/api/agent/v1/me")).status()).toBe(401);

    const started = Date.now();
    const wait = request.get(`/api/agent/v1/wait/otp?to=${encodeURIComponent(ns.address)}&timeout=45`, { headers: auth, timeout: 60_000 });
    await page.waitForTimeout(800);
    await deliverEmail(request, ns.address, "Your Acme sign-in code", "Use 604281 to sign in to Acme. It expires in 10 minutes.");
    const res = await wait;
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { timedOut: boolean; code: string; message: { to: string; subject: string } };
    expect(body.timedOut).toBe(false);
    expect(body.code).toBe("604281");
    expect(body.message.to).toBe(ns.address);
    expect(Date.now() - started).toBeLessThan(40_000);

    // The live namespace is listed for the owner.
    await page.reload();
    await expect(page.locator(".agt-rows li", { hasText: ns.address })).toBeVisible();
  } finally {
    if (ns) await request.delete(`/api/agent/v1/namespaces/${ns.id}`, { headers: auth });
    const keys = await ownerFetch<{ keys: Array<{ id: string; label: string; revokedAt: string | null }> }>(page, "/api/agent-inbox/overview");
    for (const k of keys.keys.filter((k) => k.label === label && !k.revokedAt)) await ownerFetch(page, `/api/agent-inbox/keys/${k.id}`, "DELETE");
  }
});

test("an agent asks to send; nothing goes out until a person approves in Settings", async ({ page, request }) => {
  await page.goto("/#/settings/agents");
  const label = `e2e-assistant-${Date.now().toString(36)}`;
  const created = await ownerFetch<{ key: { id: string }; token: string }>(page, "/api/agent-inbox/keys", "POST", {
    label,
    scopes: ["send"],
    aliasIds: [SEEDED_ALIAS],
  });
  try {
    const filed = await request.post("/api/agent/v1/send-requests", {
      headers: { authorization: `Bearer ${created.token}` },
      data: { to: ["customer@example.net"], subject: "Your quote from e2e", text: "Hello,\nHere is the quote you asked for.", reason: "Customer asked for a quote" },
    });
    expect(filed.status()).toBe(202);
    const req = (await filed.json()) as { id: string; status: string };
    expect(req.status).toBe("PENDING");

    await page.reload();
    const row = page.locator(".agt-approval", { hasText: "Your quote from e2e" });
    await expect(row).toBeVisible();
    await expect(row).toContainText("customer@example.net");
    await expect(row).toContainText("Customer asked for a quote");
    await row.getByRole("button", { name: "Approve & send" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Sent." })).toBeVisible();
    await expect(row).toHaveCount(0);

    const after = await request.get(`/api/agent/v1/send-requests/${req.id}`, { headers: { authorization: `Bearer ${created.token}` } });
    expect(((await after.json()) as { status: string }).status).toBe("SENT");
  } finally {
    await ownerFetch(page, `/api/agent-inbox/keys/${created.key.id}`, "DELETE");
  }
});

test("@mobile agents settings fit a phone", async ({ page }) => {
  await page.goto("/#/settings/agents");
  await expect(page.locator(".stg-main").getByRole("heading", { level: 1, name: "Inbox for AI agents & testing" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create key" })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
