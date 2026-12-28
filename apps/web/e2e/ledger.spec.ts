import { expect, test, type Page, type Route } from "@playwright/test";
import type {
  BriefingDigest,
  BriefingSettings,
  LedgerOverview,
  LedgerSubscriptionView,
} from "@mailvault/shared";

/*
 * M4 — the ledger page and the daily briefing.
 *
 * The seeded e2e mailbox has no receipts, and ingesting mail here would change the message
 * counts every later suite asserts. So one test reads the real API on the seed (shape only,
 * nothing written), and the UI tests answer `/api/ledger` and `/api/briefing` from a fixed
 * overview. Ingest, extraction, reminders and the briefing composer have their own
 * integration suite in apps/worker/test/integration.
 */

function ym(delta: number): string {
  const d = new Date();
  const x = new Date(d.getFullYear(), d.getMonth() + delta, 1);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}`;
}

const NOW = ym(0);
const SERIES = [-5, -4, -3, -2, -1, 0].map((delta, i) => ({
  month: ym(delta),
  totals: [
    { currency: "JPY", amountMinor: [6100, 9800, 15200, 8900, 12400, 11700][i]! },
    ...(delta === 0 ? [{ currency: "VND", amountMinor: 245000 }] : []),
  ],
}));

function sub(
  over: Partial<LedgerSubscriptionView> & Pick<LedgerSubscriptionView, "id" | "merchant">,
): LedgerSubscriptionView {
  return {
    merchantKey: over.merchant.toLowerCase(),
    aliasId: "00000000-0000-4000-8000-00000000al01",
    aliasAddress: "github-x9f2@demo.example",
    aliasStatus: "ACTIVE",
    amountMinor: 980,
    currency: "JPY",
    period: "monthly",
    nextChargeAt: null,
    trialEndsAt: null,
    status: "active",
    lastMessageId: null,
    cancelledAt: null,
    dueInDays: 30,
    ...over,
  };
}

function entry(
  id: string,
  merchant: string,
  amountMinor: number | null,
  currency: string | null,
  kind = "receipt",
) {
  return {
    id,
    messageId: `msg-${id}`,
    aliasId: null,
    aliasAddress: null,
    kind,
    merchant,
    merchantKey: merchant.toLowerCase(),
    amountMinor,
    currency,
    occurredAt: `${NOW}-03T09:00:00.000Z`,
    period: null,
    nextChargeAt: null,
    trialEndsAt: null,
    orderRef: null,
    trackingRef: null,
    source: "rule",
    confidence: 0.9,
    evidence: amountMinor === null ? null : `Total ${amountMinor}`,
    subject: `${merchant} receipt`,
  } as LedgerOverview["entries"][number];
}

const OVERVIEW: LedgerOverview = {
  month: NOW,
  // The API orders totals by size: one Shopee order in dong outweighs every yen receipt.
  totals: [
    { currency: "VND", amountMinor: 245000 },
    { currency: "JPY", amountMinor: 11700 },
    { currency: "USD", amountMinor: 10100 },
  ],
  merchants: [
    { merchant: "Shopee", merchantKey: "shopee", currency: "VND", amountMinor: 245000, count: 1 },
    {
      merchant: "Amazon JP",
      merchantKey: "amazon jp",
      currency: "JPY",
      amountMinor: 6480,
      count: 1,
    },
  ],
  series: SERIES,
  entries: [
    entry("e1", "Shopee", 245000, "VND", "order"),
    entry("e2", "Amazon JP", 6480, "JPY", "order"),
    entry("e3", "Rakuten", 3280, "JPY", "order"),
    entry("e4", "Netflix", 1490, "JPY", "subscription"),
    entry("e5", "Apple", 450, "JPY", "subscription"),
    entry("e6", "Notion", 9600, "USD", "renewal"),
    entry("e7", "Yamato", null, null, "shipping"),
  ],
  subscriptions: [
    sub({
      id: "s-spotify",
      merchant: "Spotify",
      aliasId: "00000000-0000-4000-8000-0000000spot1",
      aliasAddress: "spotify-k2q7@demo.example",
      status: "trial",
      dueInDays: 2,
      trialEndsAt: `${NOW}-30`,
    }),
    sub({ id: "s-cf", merchant: "Cloudflare", amountMinor: 500, currency: "USD", dueInDays: 5 }),
    sub({
      id: "s-netflix",
      merchant: "Netflix",
      amountMinor: 1490,
      dueInDays: 31,
      lastMessageId: "msg-e4",
    }),
    sub({
      id: "s-old",
      merchant: "Hulu",
      status: "cancelled",
      dueInDays: null,
      cancelledAt: `${NOW}-01T00:00:00.000Z`,
    }),
  ],
  pendingAi: 0,
};

const SETTINGS: BriefingSettings = {
  enabled: true,
  time: "07:30",
  tzOffsetMin: 540,
  lang: "en",
  push: false,
  email: false,
};
const DIGEST: BriefingDigest = {
  day: `${NOW}-28`,
  lang: "en",
  generatedAt: new Date().toISOString(),
  headline: "2 need you · 1 code · 1 on its way · 1 charge soon",
  seen: false,
  sections: [
    {
      id: "needs",
      title: "Needs you",
      more: 0,
      items: [{ messageId: "m-needs", title: "Linh Phạm", detail: "CNC frame drawing – rev.3" }],
    },
    {
      id: "codes",
      title: "Codes",
      more: 0,
      items: [{ messageId: "m-code", title: "Code from GitHub", badge: "••••••" }],
    },
    {
      id: "deliveries",
      title: "On the way",
      more: 0,
      items: [
        { messageId: "m-ship", title: "Shopee", detail: "due Dec 30 · tracking SPXVN0428812391" },
      ],
    },
    {
      id: "bills",
      title: "Charges soon",
      more: 0,
      items: [
        { href: "/ledger?sub=s-spotify", title: "Spotify", detail: "trial ends in 2 days · ¥980" },
      ],
    },
  ],
};

async function mockLedger(page: Page, opts: { seen?: boolean } = {}) {
  const calls: { cancel: unknown[]; seen: number } = { cancel: [], seen: 0 };
  await page.route(/\/api\/ledger\/subscriptions\/[^/]+\/cancel$/, async (route: Route) => {
    calls.cancel.push(route.request().postDataJSON());
    const s = OVERVIEW.subscriptions[0]!;
    await route.fulfill({
      json: { subscription: { ...s, status: "cancelled" }, aliasBurned: true, sharedWith: 0 },
    });
  });
  await page.route(/\/api\/ledger(\?.*)?$/, (route) => route.fulfill({ json: OVERVIEW }));
  await page.route(/\/api\/briefing\/seen$/, async (route) => {
    calls.seen += 1;
    await route.fulfill({ json: { ok: true } });
  });
  await page.route(/\/api\/briefing$/, (route) =>
    route.fulfill({
      json: { settings: SETTINGS, digest: { ...DIGEST, seen: opts.seen ?? false } },
    }),
  );
  return calls;
}

test("ledger API answers on the seeded mailbox and the rail opens the page", async ({ page }) => {
  await page.goto("/#/inbox?tab=all");
  const shapes = await page.evaluate(async () => {
    const tz = String(-new Date().getTimezoneOffset());
    const [l, b, s] = await Promise.all([
      fetch(`/api/ledger?tz=${tz}`).then(async (r) => ({ status: r.status, body: await r.json() })),
      fetch("/api/briefing").then(async (r) => ({ status: r.status, body: await r.json() })),
      fetch("/api/briefing/settings").then(async (r) => ({
        status: r.status,
        body: await r.json(),
      })),
    ]);
    return {
      ledger: l.status,
      ledgerKeys: Object.keys(l.body).sort(),
      seriesLen: Array.isArray(l.body.series) ? l.body.series.length : -1,
      briefing: b.status,
      hasSettings: typeof b.body.settings?.enabled === "boolean",
      settings: s.status,
      time: s.body.time,
    };
  });
  expect(shapes.ledger).toBe(200);
  expect(shapes.ledgerKeys).toEqual([
    "entries",
    "merchants",
    "month",
    "pendingAi",
    "series",
    "subscriptions",
    "totals",
  ]);
  expect(shapes.seriesLen).toBe(6);
  expect(shapes.briefing).toBe(200);
  expect(shapes.hasSettings).toBe(true);
  expect(shapes.settings).toBe(200);
  expect(shapes.time).toMatch(/^\d{2}:\d{2}$/);

  await page.locator(".app-rail").getByRole("link", { name: "Ledger" }).click();
  await expect(page).toHaveURL(/#\/ledger/);
  await expect(page.getByRole("heading", { level: 1, name: "Ledger" })).toBeVisible();
  await expect(page.locator(".ledger-totals, .ledger-empty").first()).toBeVisible();
});

test("ledger: headline and bars follow the most-used currency; cancel is offered where it matters", async ({
  page,
}) => {
  const calls = await mockLedger(page);
  await page.goto("/#/ledger");

  // Five yen receipts beat one large dong order: yen leads, dong and dollars follow, never summed.
  const figs = page.locator(".ledger-total-list > span");
  await expect(figs.first()).toHaveAttribute("data-currency", "JPY");
  await expect(figs.first()).toHaveClass(/ledger-total-main/);
  await expect(page.locator(".ledger-bars")).toHaveAttribute("data-currency", "JPY");
  await expect(page.locator(".ledger-trend-cap")).toHaveText("Last six months, JPY");
  await expect(page.locator(".ledger-bar")).toHaveCount(6);
  await expect(page.locator(".ledger-bar.is-now .ledger-bar-fill")).toHaveAttribute(
    "style",
    /--h: 77%/,
  );
  await expect(page.locator(".ledger-bar").nth(2).locator(".ledger-bar-fill")).toHaveAttribute(
    "style",
    /--h: 100%/,
  );

  // The text button sits only on the trial and the charge due this week.
  const rows = page.locator(".ledger-list").first().locator(".ledger-sub");
  await expect(rows).toHaveCount(3);
  await expect(
    page.locator('[data-sub="s-spotify"]').getByRole("button", { name: "Cancelled it…" }),
  ).toBeVisible();
  await expect(
    page.locator('[data-sub="s-cf"]').getByRole("button", { name: "Cancelled it…" }),
  ).toBeVisible();
  await expect(
    page.locator('[data-sub="s-netflix"]').getByRole("button", { name: "Cancelled it…" }),
  ).toHaveCount(0);
  // Only the trial wears the lemon "soon" tag (≤ 3 days); the 5-day charge does not.
  await expect(page.locator('[data-sub="s-spotify"] .ledger-due.is-soon')).toBeVisible();
  await expect(page.locator('[data-sub="s-cf"] .ledger-due.is-soon')).toHaveCount(0);

  // The row's More is an icon button; a far-off charge is cancelled from inside it.
  const more = page.locator('[data-sub="s-netflix"]').getByRole("button", { name: "More" });
  await expect(more).toHaveClass(/icon-btn/);
  await expect(more).toHaveText("");
  await more.click();
  await expect(page.getByRole("menuitem", { name: "Mark cancelled" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Open the mail" })).toBeVisible();
  await page.keyboard.press("Escape");

  // Cancel & burn on the trial: its alias is its own, so turning it off is on by default.
  await page
    .locator('[data-sub="s-spotify"]')
    .getByRole("button", { name: "Cancelled it…" })
    .click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Spotify");
  await expect(dialog.getByRole("checkbox")).toBeChecked();
  await dialog.getByRole("button", { name: "Cancel & turn off address" }).click();
  await expect(dialog).toHaveCount(0);
  expect(calls.cancel).toHaveLength(1);
  expect(calls.cancel[0]).toMatchObject({ burnAlias: true });
  await expect(page.locator(".banner.ok")).toContainText("spotify-k2q7@demo.example");

  // An alias shared with other live subscriptions is not burned by default.
  await page.locator('[data-sub="s-cf"]').getByRole("button", { name: "Cancelled it…" }).click();
  await expect(page.getByRole("dialog").getByRole("checkbox")).not.toBeChecked();
  await expect(page.getByRole("dialog")).toContainText("1 other subscription");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();

  // Cancelled subscriptions fold away under their own summary.
  await expect(page.locator(".ledger-cancelled summary")).toHaveText("1 cancelled");
});

test("briefing: panel on the ledger, strip on the inbox, hidden for the day", async ({ page }) => {
  const calls = await mockLedger(page);
  await page.goto("/#/ledger");
  const panel = page.locator('[data-briefing="panel"]');
  await expect(panel).toContainText(DIGEST.headline);
  for (const id of ["needs", "codes", "deliveries", "bills"])
    await expect(panel.locator(`[data-section="${id}"]`)).toBeVisible();
  // A code is never repeated in clear, and an order number never shows up as one.
  await expect(panel.locator('[data-section="codes"] .briefing-item-badge')).toHaveText("••••••");
  await expect(panel.locator('[data-section="codes"]')).not.toContainText("SPXVN");
  await panel
    .locator('[data-section="bills"]')
    .getByRole("link", { name: /Spotify/ })
    .click();
  await expect(page).toHaveURL(/#\/ledger\?sub=s-spotify/);
  await expect(page.locator('[data-sub="s-spotify"]')).toHaveClass(/is-focused/);

  await page.goto("/#/inbox?tab=all");
  const strip = page.locator('[data-briefing="strip"]');
  await expect(strip).toBeVisible();
  await strip.getByRole("button", { name: /Briefing/ }).click();
  await expect(strip.locator('[data-section="needs"]')).toBeVisible();
  await strip.getByRole("button", { name: "Hide for today" }).click();
  await expect(strip).toHaveCount(0);
  await expect.poll(() => calls.seen).toBe(1);
});

test("briefing strip stays away once today's is seen", async ({ page }) => {
  await mockLedger(page, { seen: true });
  const answered = page.waitForResponse(/\/api\/briefing$/);
  await page.goto("/#/inbox?tab=all");
  await answered;
  await expect(page.locator(".list-head")).toBeVisible();
  await expect(page.locator('[data-briefing="strip"]')).toHaveCount(0);
});

test("@mobile ledger fits a phone in Vietnamese", async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem("mailvault-lang", "vi"));
  await mockLedger(page);
  await page.goto("/#/ledger");
  await expect(page.getByRole("heading", { level: 1, name: "Sổ chi tiêu" })).toBeVisible();
  // "T7 … T12", not "thg 7": six labels that never touch.
  const labels = page.locator(".ledger-bar-label");
  await expect(labels).toHaveCount(6);
  await expect(labels.last()).toHaveText(/^T\d{1,2}$/);
  const boxes = await labels.evaluateAll((els) =>
    els.map((e) => e.getBoundingClientRect()).map((r) => [r.left, r.right]),
  );
  for (let i = 1; i < boxes.length; i++) expect(boxes[i]![0]).toBeGreaterThan(boxes[i - 1]![1]);
  // Entry dates are a bare day/month that fits its column.
  await expect(page.locator(".ledger-date").first()).toHaveText(/^\d{1,2}\/\d{1,2}$/);
  // Nothing scrolls sideways.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});
