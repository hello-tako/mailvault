import { expect, test, type Page } from "@playwright/test";
import { resetSeededFlags, resetSeededMail } from "./fixtures";

const M1 = "00000000-0000-4000-8000-0000000000m1";
const M4 = "00000000-0000-4000-8000-0000000000m4";
const ALIAS_ID = "00000000-0000-4000-8000-00000000al01";
const ALIAS_ADDRESS = "github-x9f2@demo.example";
const MAILBOX_DOMAIN = "demo.example";

async function capture(page: Page, name: string) {
  const dimensions = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(dimensions.scrollWidth, `${name} must fit the phone viewport`).toBeLessThanOrEqual(
    dimensions.clientWidth + 1,
  );
  await page.screenshot({ path: `e2e-screens/quiet-signal-v2-${name}.png`, fullPage: true });
}

function threadMessage(id: string, subject: string, receivedAt: string) {
  return {
    authVerdict: "TRUSTED",
    id,
    aliasId: ALIAS_ID,
    aliasAddress: ALIAS_ADDRESS,
    aliasLabel: "GitHub (demo)",
    domainName: MAILBOX_DOMAIN,
    envelopeFrom: "no-reply@example.org",
    headerFrom: "Example Community <no-reply@example.org>",
    headerTo: "news-d7k2q1@demo.example",
    subject,
    preview: "Thanks for the notes — I moved the thread to the tracker.",
    receivedAt,
    isRead: true,
    starred: false,
    archived: false,
    ruleTag: null,
    hasAttachments: false,
    attachmentCount: 0,
    codeCount: 0,
    linkCount: 0,
    direction: "IN",
    threadRootId: M4,
    sendStatus: null,
    cc: null,
  };
}

test("phone: all 18 approved Quiet Signal v2 states render and fit @mobile", async ({ page }) => {
  test.setTimeout(90_000);

  const draft = {
    id: "quiet-signal-draft-1",
    fromAddress: "github-x9f2@demo.example",
    to: null,
    cc: null,
    bcc: null,
    subject: "Quarterly update",
    text: "Hi, just a quick update on the quarterly results. Let me know if you have any questions.",
    replyToMessageId: null,
    createdAt: "2026-12-20T08:00:00.000Z",
    updatedAt: "2026-12-24T23:30:00.000Z",
  };
  const drafts = [
    draft,
    {
      ...draft,
      id: "quiet-signal-draft-2",
      to: "ava@example.test",
      subject: "Project timeline",
      text: "Here’s the updated project timeline for your review.",
      updatedAt: "2026-12-23T08:00:00.000Z",
    },
    {
      ...draft,
      id: "quiet-signal-draft-3",
      to: "taylor@example.test",
      subject: "Re: Marketing plan",
      text: "Thanks for the feedback. I’ve updated the plan with the key points.",
      updatedAt: "2026-12-22T08:00:00.000Z",
    },
  ];
  let draftReads = 0;

  await page.route("**/api/drafts", async (route) => {
    await route.fulfill({ status: 200, json: { items: drafts } });
  });
  await page.route("**/api/drafts/quiet-signal-draft-1", async (route) => {
    if (route.request().method() === "GET") {
      draftReads += 1;
      await route.fulfill({ status: 200, json: { draft } });
      return;
    }
    await route.continue();
  });

  const attachmentDetail = {
    authVerdict: "TRUSTED",
    id: "quiet-signal-attachment-message",
    aliasId: ALIAS_ID,
    aliasAddress: ALIAS_ADDRESS,
    aliasLabel: "GitHub (demo)",
    domainName: MAILBOX_DOMAIN,
    envelopeFrom: "ava@example.test",
    headerFrom: "Ava Morgan <ava@example.test>",
    headerTo: ALIAS_ADDRESS,
    subject: "Project overview and next steps",
    preview: "Project overview and next steps for the team.",
    receivedAt: "2026-12-23T10:00:00.000Z",
    isRead: true,
    starred: false,
    archived: false,
    ruleTag: null,
    hasAttachments: true,
    attachmentCount: 2,
    codeCount: 0,
    linkCount: 0,
    direction: "IN",
    threadRootId: "quiet-signal-attachment-message",
    sendStatus: null,
    cc: null,
    providerMessageId: null,
    rawSize: 2400,
    extractedCodes: [],
    verificationLinks: [],
    attachments: [
      {
        id: "quiet-signal-pdf",
        filename: "project-brief.pdf",
        contentType: "application/pdf",
        size: 862208,
        contentId: null,
        downloadPath: "/api/messages/quiet-signal-attachment-message/attachments/quiet-signal-pdf",
      },
      {
        id: "quiet-signal-image",
        filename: "campaign-moodboard.png",
        contentType: "image/png",
        size: 3355443,
        contentId: null,
        downloadPath: "/api/messages/quiet-signal-attachment-message/attachments/quiet-signal-image",
      },
    ],
    htmlBody: null,
    textBody: "Project overview and next steps for the team.",
    parseDegraded: false,
    auth: null,
    appliedRuleNote: null,
    inReplyTo: null,
    references: [],
    replyTo: null,
    sendError: null,
    recipients: [],
    listUnsubscribe: null,
    oneClickUnsubscribe: false,
  };

  await page.route("**/api/messages**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/messages" && url.searchParams.get("q") === "has:attachment") {
      await route.fulfill({
        status: 200,
        json: { items: [{ id: attachmentDetail.id }], nextCursor: null, total: 1 },
      });
      return;
    }
    if (url.pathname === `/api/messages/${M4}-first`) {
      await route.fulfill({
        status: 200,
        json: {
          ...attachmentDetail,
          id: `${M4}-first`,
          subject: "Design review brief",
          preview: "The first review draft is ready for the team.",
          receivedAt: "2026-09-18T18:10:00.000Z",
          threadRootId: M4,
          hasAttachments: false,
          attachmentCount: 0,
          attachments: [],
          textBody: "The first review draft is ready for the team.",
        },
      });
      return;
    }
    if (url.pathname === `/api/messages/${attachmentDetail.id}`) {
      await route.fulfill({ status: 200, json: attachmentDetail });
      return;
    }
    await route.continue();
  });

  await page.route("**/api/threads/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith(M4)) {
      await route.fulfill({
        status: 200,
        json: {
          id: M4,
          items: [
            threadMessage(`${M4}-first`, "Design review brief", "2026-09-18T18:10:00.000Z"),
            threadMessage(M4, "Re: Design review follow-up", "2026-09-18T19:45:00.000Z"),
          ],
        },
      });
      return;
    }
    await route.continue();
  });

  await page.goto("/#/inbox");
  await resetSeededMail(page);
  await resetSeededFlags(page, [M1]);
  await page.reload();
  await expect(page.locator(".msg")).toHaveCount(5);
  await capture(page, "01-inbox");

  await page.getByRole("button", { name: "Filters" }).click();
  const streamFilters = page.getByRole("dialog").getByRole("tablist", { name: "Inbox stream filters" });
  await streamFilters.getByRole("tab", { name: "VIP" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Priority" })).toBeVisible();
  await capture(page, "02-priority");
  await page.getByRole("tablist", { name: "Message filters" }).getByRole("tab", { name: "All" }).click();

  await page.goto("/#/inbox?view=unread");
  await expect(page.locator(".msg")).toHaveCount(2);
  await capture(page, "03-unread");

  await page.goto("/#/inbox?view=starred");
  await expect(page.locator(".msg")).toHaveCount(1);
  await capture(page, "04-starred");

  await page.goto("/#/inbox?view=snoozed");
  await expect(page.getByRole("heading", { level: 1, name: "Snoozed" })).toBeVisible();
  await capture(page, "05-snoozed");

  await page.goto("/#/inbox?view=sent");
  await expect(page.getByRole("heading", { level: 1, name: "Sent" })).toBeVisible();
  await capture(page, "06-sent");

  await page.goto("/#/inbox");
  await page.getByRole("button", { name: "Filters" }).click();
  await page.getByRole("link", { name: "Drafts" }).click();
  await expect(page).toHaveURL(/#\/drafts$/);
  await expect(page.getByRole("heading", { level: 1, name: "Drafts" })).toBeVisible();
  await expect(page.locator(".mobile-draft-row")).toHaveCount(3);
  await capture(page, "07-drafts");
  await page.locator(".mobile-draft-row").first().click();
  await expect(page.locator(".compose-win")).toBeVisible();
  await expect.poll(() => draftReads).toBeGreaterThan(0);
  await page.locator(".compose-win").getByRole("button", { name: "Close" }).click();

  await page.goto("/#/inbox?view=archived");
  await expect(page.getByRole("heading", { level: 1, name: "Archive" })).toBeVisible();
  await capture(page, "08-archive");

  await page.goto("/#/inbox?view=spam");
  await expect(page.getByRole("heading", { level: 1, name: "Spam" })).toBeVisible();
  await capture(page, "09-spam");

  await page.goto("/#/inbox?view=trash");
  await expect(page.getByRole("heading", { level: 1, name: "Trash" })).toBeVisible();
  await capture(page, "10-trash");

  await page.goto("/#/inbox");
  await page.locator("nav.mobile-bottom-nav").getByRole("button", { name: "Search" }).click();
  const search = page.getByRole("dialog", { name: "Search" }).locator('input[type="search"]');
  await search.fill("digest");
  await search.press("Enter");
  await expect(page.locator(".msg")).toHaveCount(1);
  await capture(page, "11-search");

  await page.goto("/#/categories");
  await expect(page.getByRole("heading", { level: 1, name: "Categories" })).toBeVisible();
  await expect(page.locator(".quiet-category-row")).toHaveCount(5);
  await capture(page, "12-categories");

  await page.goto(`/#/messages/${M1}`);
  await expect(page.locator(".reader-shell")).toBeVisible();
  await capture(page, "13-message-detail");

  await page.goto(`/#/messages/${M4}`);
  await page.getByRole("button", { name: "Stacked thread view" }).click();
  await expect(page.locator(".thread-stack-card")).toHaveCount(2);
  await capture(page, "14-thread");

  await page.goto("/#/inbox");
  await page.locator(".mobile-compose-fab").click();
  const composeDialog = page.getByRole("dialog", { name: "New message" });
  await expect(composeDialog).toBeVisible();
  await capture(page, "15-compose");
  await composeDialog.getByRole("button", { name: "Close" }).click();

  await page.goto("/#/inbox");
  await page.getByRole("button", { name: "Filters" }).click();
  await page.getByRole("link", { name: "Attachments" }).click();
  await expect(page).toHaveURL(/#\/attachments$/);
  await expect(page.getByRole("heading", { level: 1, name: "Attachments" })).toBeVisible();
  await expect(page.locator(".mobile-attachment-card")).toHaveCount(2);
  await capture(page, "16-attachments");
  await page.getByRole("button", { name: "Images" }).click();
  await expect(page.locator(".mobile-attachment-card")).toHaveCount(1);
  await page.getByRole("button", { name: "Documents" }).click();
  await expect(page.locator(".mobile-attachment-card")).toHaveCount(1);
  await expect(page.locator(".mobile-attachment-name")).toHaveAttribute("href", /quiet-signal-pdf/);

  await page.goto("/#/contacts");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await capture(page, "17-contacts");

  await page.goto("/#/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await capture(page, "18-settings");
});
