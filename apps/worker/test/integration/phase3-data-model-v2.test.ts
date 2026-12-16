import { beforeAll, describe, expect, it } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import { BulkMessageAction } from "@mailvault/shared";
import type { Env } from "../../src/env";
import worker, { MailTimerWorkflow } from "../../src/index";
import { ingestEmail } from "../../src/mail/ingest";
import { saveMessageAiDecision } from "../../src/db/ai";
import { purgeExpiredTrash } from "../../src/db/messages";
import { newGrant } from "../../src/db/security";
import { STEP_UP_HEADER } from "../../src/security/irreversible";
import { getTestBindings, type TestBindings } from "./_mf";

let bindings: TestBindings;
let TEST_ENV: Env;
let DB: D1Database;
let BUCKET: R2Bucket;

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const j = async (r: Response): Promise<any> => r.json();
const H = { "x-mailvault": "1", "content-type": "application/json" };
const req = (path: string, init: RequestInit = {}): Request =>
  new Request(`http://localhost${path}`, {
    ...init,
    headers: { origin: "http://localhost", ...(init.headers ?? {}) },
  });

let domainId = "";
let aliasId = "";
let aliasAddress = "";
const sentWire: unknown[] = [];

function rawMime(opts: {
  from: string;
  to: string;
  subject: string;
  body: string;
  messageId?: string;
  inReplyTo?: string;
}): Uint8Array {
  const lines = [
    `From: ${opts.from}`,
    `To: ${opts.to}`,
    `Subject: ${opts.subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${opts.messageId ?? `${crypto.randomUUID()}@sender.example`}>`,
    ...(opts.inReplyTo ? [`In-Reply-To: <${opts.inReplyTo}>`, `References: <${opts.inReplyTo}>`] : []),
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset="utf-8"`,
    "",
    opts.body,
  ];
  return new TextEncoder().encode(lines.join("\r\n"));
}

async function seedInbound(opts: {
  from: string;
  subject: string;
  body: string;
  messageId?: string;
  inReplyTo?: string;
}): Promise<string> {
  const bytes = rawMime({
    from: opts.from,
    to: aliasAddress,
    subject: opts.subject,
    body: opts.body,
    messageId: opts.messageId,
    inReplyTo: opts.inReplyTo,
  });
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(bytes);
      ctrl.close();
    },
  });
  const res = await ingestEmail(
    {
      from: opts.from,
      to: aliasAddress,
      headers: new Headers(),
      raw: stream,
      rawSize: bytes.byteLength,
      setReject: () => {},
    },
    TEST_ENV,
    DB,
    BUCKET,
    { resolveTxt: async () => [] },
  );
  if (res.status !== "stored") throw new Error(`Expected stored, got ${res.status}`);
  return res.messageId;
}

beforeAll(async () => {
  bindings = await getTestBindings();
  TEST_ENV = bindings.env as unknown as Env;
  DB = bindings.db;
  BUCKET = bindings.bucket;

  (TEST_ENV as unknown as { EMAIL: unknown }).EMAIL = {
    send: async (msg: unknown) => {
      sentWire.push(msg);
      return { messageId: `<p3-sent-${sentWire.length}@phase3.example>` };
    },
  };

  await DB.prepare(`DELETE FROM message_labels`).run();
  await DB.prepare(`DELETE FROM labels`).run();
  await DB.prepare(`DELETE FROM threads`).run();
  await DB.prepare(`DELETE FROM sync_log`).run();
  await DB.prepare(`DELETE FROM scheduled_sends`).run();
  await DB.prepare(`DELETE FROM messages`).run();
  await DB.prepare(`DELETE FROM aliases`).run();
  await DB.prepare(`DELETE FROM domains`).run();

  domainId = crypto.randomUUID();
  aliasId = crypto.randomUUID();
  aliasAddress = `founder@phase3.example`;
  await DB.prepare(
    `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status)
     VALUES (?1, ?2, 'phase3.example', 'active', 'full', 'READY', 'ENABLED')`,
  )
    .bind(domainId, `zone-${domainId.slice(0, 8)}`)
    .run();
  await DB.prepare(
    `INSERT INTO aliases (id, domain_id, local_part, address, status)
     VALUES (?1, ?2, 'founder', ?3, 'ACTIVE')`,
  )
    .bind(aliasId, domainId, aliasAddress)
    .run();
});

describe("Phase 3: Data Model v2 (Labels, Trash, Spam, 5 Jev Tabs, Delta Sync, Snooze, Nudges, 365d Workflows)", () => {
  it("creates multi-labels, attaches multiple labels to one message, filters by labelId/search, and bulk-updates", async () => {
    const m1 = await seedInbound({
      from: "cfo@partner.example",
      subject: "Q4 Contract Signing",
      body: "Please review the finalized Q4 contract.",
    });
    const m2 = await seedInbound({
      from: "billing@vendor.example",
      subject: "November Invoice #991",
      body: "Attached is your monthly cloud invoice.",
    });

    const createVip = await worker.fetch(
      req("/api/labels", {
        method: "POST",
        headers: H,
        body: JSON.stringify({ name: "VIP Clients", color: "#10b981", description: "Priority accounts" }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(createVip.status).toBe(201);
    const vip = await j(createVip);
    expect(vip.slug).toBe("vip-clients");

    // Duplicate label slug returns 409 conflict
    const dup = await worker.fetch(
      req("/api/labels", {
        method: "POST",
        headers: H,
        body: JSON.stringify({ name: "vip clients", color: "#ef4444" }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(dup.status).toBe(409);

    const createFin = await worker.fetch(
      req("/api/labels", {
        method: "POST",
        headers: H,
        body: JSON.stringify({ name: "Finance Ops", color: "#f59e0b" }),
      }),
      TEST_ENV,
      CTX,
    );
    const fin = await j(createFin);

    // Attach BOTH labels to m1 (many-to-many)
    const patch = await worker.fetch(
      req(`/api/messages/${m1}/labels`, {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ addLabelIds: [vip.id, fin.id], removeLabelIds: [] }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(patch.status).toBe(200);
    const patched = await j(patch);
    expect(patched.labels).toHaveLength(2);

    // Filter by labelId & search `label:vip-clients`
    const byId = await j(
      await worker.fetch(req(`/api/messages?labelId=${encodeURIComponent(vip.id)}`, { headers: H }), TEST_ENV, CTX),
    );
    expect(byId.items.map((x: any) => x.id)).toEqual([m1]);
    expect(byId.items[0].labels).toHaveLength(2);

    const byQuery = await j(
      await worker.fetch(req(`/api/messages?q=${encodeURIComponent("label:vip-clients")}`, { headers: H }), TEST_ENV, CTX),
    );
    expect(byQuery.items.map((x: any) => x.id)).toEqual([m1]);

    // Bulk add label `fin` to m2
    const bulkAdd = await worker.fetch(
      req("/api/messages/bulk/labels", {
        method: "POST",
        headers: H,
        body: JSON.stringify({ messageIds: [m1, m2], labelId: fin.id, action: "add" }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(bulkAdd.status).toBe(200);

    // Label counts reflect both messages
    const listedLabels = await j(await worker.fetch(req("/api/labels", { headers: H }), TEST_ENV, CTX));
    const finSummary = listedLabels.items.find((l: any) => l.id === fin.id);
    expect(finSummary.messageCount).toBe(2);

    // Rename & delete label cleanly
    const renamed = await worker.fetch(
      req(`/api/labels/${fin.id}`, {
        method: "PATCH",
        headers: H,
        body: JSON.stringify({ name: "Accounting" }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(renamed.status).toBe(200);
    expect((await j(renamed)).slug).toBe("accounting");

    const del = await worker.fetch(req(`/api/labels/${fin.id}`, { method: "DELETE", headers: H }), TEST_ENV, CTX);
    expect(del.status).toBe(200);
    const detailAfter = await j(await worker.fetch(req(`/api/messages/${m1}`, { headers: H }), TEST_ENV, CTX));
    expect(detailAfter.labels.map((l: any) => l.id)).toEqual([vip.id]);
  });

  it("supports 30-day Trash with Instant Undo, auto-purge of >30d Trash, and passkey-gated Empty Trash", async () => {
    const mTrash = await seedInbound({
      from: "newsletter@promo.example",
      subject: "Temporary Promo",
      body: "Flash sale ends tonight.",
    });
    const mOldTrash = await seedInbound({
      from: "expired@promo.example",
      subject: "Ancient Trash Item",
      body: "Should be purged automatically after 30 days.",
    });

    // Move to Trash (reversible)
    const toTrash = await worker.fetch(
      req(`/api/messages/${mTrash}/trash`, { method: "POST", headers: H, body: "{}" }),
      TEST_ENV,
      CTX,
    );
    expect(toTrash.status).toBe(200);

    // Absent from default inbox, present in folder=trash and `in:trash`
    const inboxList = await j(await worker.fetch(req("/api/messages", { headers: H }), TEST_ENV, CTX));
    expect(inboxList.items.some((x: any) => x.id === mTrash)).toBe(false);

    const trashList = await j(
      await worker.fetch(req("/api/messages?folder=trash", { headers: H }), TEST_ENV, CTX),
    );
    expect(trashList.items.some((x: any) => x.id === mTrash)).toBe(true);

    const searchTrash = await j(
      await worker.fetch(req(`/api/messages?q=${encodeURIComponent("in:trash")}`, { headers: H }), TEST_ENV, CTX),
    );
    expect(searchTrash.items.some((x: any) => x.id === mTrash)).toBe(true);

    // Instant Undo back to Inbox
    const restore = await worker.fetch(
      req(`/api/messages/${mTrash}/restore`, { method: "POST", headers: H, body: "{}" }),
      TEST_ENV,
      CTX,
    );
    expect(restore.status).toBe(200);
    const inboxAfterRestore = await j(await worker.fetch(req("/api/messages", { headers: H }), TEST_ENV, CTX));
    expect(inboxAfterRestore.items.some((x: any) => x.id === mTrash)).toBe(true);

    // Bulk move both to Trash, backdate mOldTrash by 31 days, and run cron purgeExpiredTrash
    await worker.fetch(
      req("/api/messages/bulk", {
        method: "POST",
        headers: H,
        body: JSON.stringify({ ids: [mTrash, mOldTrash], action: BulkMessageAction.Trash }),
      }),
      TEST_ENV,
      CTX,
    );
    const thirtyOneDaysAgo = new Date(Date.now() - 31 * 86_400_000).toISOString();
    await DB.prepare(`UPDATE messages SET trashed_at = ?2 WHERE id = ?1`)
      .bind(mOldTrash, thirtyOneDaysAgo)
      .run();

    const purged = await purgeExpiredTrash(DB, 30);
    expect(purged).toBe(1);

    // Empty Trash requires Passkey step-up
    const emptyNoGrant = await worker.fetch(
      req("/api/messages/trash/empty", { method: "POST", headers: H, body: "{}" }),
      TEST_ENV,
      CTX,
    );
    expect(emptyNoGrant.status).toBe(403);

    const grant = await newGrant(DB, 60_000);
    const emptyWithGrant = await worker.fetch(
      req("/api/messages/trash/empty", {
        method: "POST",
        headers: { ...H, [STEP_UP_HEADER]: grant.token },
        body: "{}",
      }),
      TEST_ENV,
      CTX,
    );
    expect(emptyWithGrant.status).toBe(200);
    expect((await j(emptyWithGrant)).removed).toBeGreaterThanOrEqual(1);
  });

  it("isolates Spam/Quarantine (manual + Jev auto-quarantine) and partitions 5 automatic Jev category tabs", async () => {
    const mPrimary = await seedInbound({ from: "alice@team.example", subject: "Product Roadmap", body: "Let us meet tomorrow." });
    const mFinance = await seedInbound({ from: "stripe@payments.example", subject: "Payout Receipt", body: "Your payout was settled." });
    const mPromo = await seedInbound({ from: "deals@shop.example", subject: "50% Off Weekend", body: "Limited deal." });
    const mSocial = await seedInbound({ from: "notify@social.example", subject: "New Mention", body: "Bob mentioned you." });
    const mPhish = await seedInbound({ from: "evil@fake-bank.example", subject: "Urgent Account Suspended", body: "Wire funds now." });

    await saveMessageAiDecision(DB, mPrimary, {
      engine: "typesafe-jev",
      model: "jev-v1",
      category: "primary",
      categoryProbabilities: { primary: 0.92 },
      categoryConfidence: 0.92,
      urgencyScore: 2,
      urgencyLabel: "high",
      phishingProb: 0.02,
      needsReply: true,
      needsReplyProb: 0.91,
      safeForAutomationProb: 0.95,
      safeForAutomation: true,
      evaluatedAt: new Date().toISOString(),
    });
    await saveMessageAiDecision(DB, mFinance, {
      engine: "typesafe-jev",
      model: "jev-v1",
      category: "finance",
      categoryProbabilities: { finance: 0.95 },
      categoryConfidence: 0.95,
      urgencyScore: 1,
      urgencyLabel: "normal",
      phishingProb: 0.01,
      needsReply: false,
      needsReplyProb: 0.08,
      safeForAutomationProb: 0.98,
      safeForAutomation: true,
      evaluatedAt: new Date().toISOString(),
    });
    await saveMessageAiDecision(DB, mPromo, {
      engine: "typesafe-jev",
      model: "jev-v1",
      category: "promotions",
      categoryProbabilities: { promotions: 0.96 },
      categoryConfidence: 0.96,
      urgencyScore: 0,
      urgencyLabel: "low",
      phishingProb: 0.05,
      needsReply: false,
      needsReplyProb: 0.02,
      safeForAutomationProb: 0.99,
      safeForAutomation: true,
      evaluatedAt: new Date().toISOString(),
    });
    await saveMessageAiDecision(DB, mSocial, {
      engine: "typesafe-jev",
      model: "jev-v1",
      category: "social",
      categoryProbabilities: { social: 0.91 },
      categoryConfidence: 0.91,
      urgencyScore: 0,
      urgencyLabel: "low",
      phishingProb: 0.03,
      needsReply: false,
      needsReplyProb: 0.12,
      safeForAutomationProb: 0.94,
      safeForAutomation: true,
      evaluatedAt: new Date().toISOString(),
    });
    // High phishing probability auto-quarantines into Spam!
    await saveMessageAiDecision(DB, mPhish, {
      engine: "typesafe-jev",
      model: "jev-v1",
      category: "spam",
      categoryProbabilities: { spam: 0.97 },
      categoryConfidence: 0.97,
      urgencyScore: 3,
      urgencyLabel: "critical",
      phishingProb: 0.96,
      needsReply: false,
      needsReplyProb: 0.01,
      safeForAutomationProb: 0.02,
      safeForAutomation: false,
      evaluatedAt: new Date().toISOString(),
    });

    const spamFolder = await j(
      await worker.fetch(req("/api/messages?folder=spam", { headers: H }), TEST_ENV, CTX),
    );
    expect(spamFolder.items.some((x: any) => x.id === mPhish)).toBe(true);

    const financeTab = await j(
      await worker.fetch(req("/api/messages?category=finance", { headers: H }), TEST_ENV, CTX),
    );
    expect(financeTab.items.map((x: any) => x.id)).toEqual([mFinance]);

    const promoSearch = await j(
      await worker.fetch(req(`/api/messages?q=${encodeURIComponent("category:promotions")}`, { headers: H }), TEST_ENV, CTX),
    );
    expect(promoSearch.items.map((x: any) => x.id)).toEqual([mPromo]);

    const counters = await j(await worker.fetch(req("/api/messages/counters", { headers: H }), TEST_ENV, CTX));
    expect(counters.spam.total).toBeGreaterThanOrEqual(1);
    expect(counters.categories.finance.total).toBe(1);
    expect(counters.categories.promotions.total).toBe(1);
    expect(counters.categories.social.total).toBe(1);
    expect(counters.nudges).toBeGreaterThanOrEqual(1);

    // Follow-up Nudges surfaces `mPrimary` (ai_needs_reply = 1) and supports dismiss
    const nudgesBefore = await j(await worker.fetch(req("/api/messages/nudges", { headers: H }), TEST_ENV, CTX));
    expect(nudgesBefore.items.some((n: any) => n.message.id === mPrimary && n.reason === "needs_reply")).toBe(true);

    const dismiss = await worker.fetch(
      req(`/api/messages/${mPrimary}/nudge/dismiss`, { method: "POST", headers: H, body: "{}" }),
      TEST_ENV,
      CTX,
    );
    expect(dismiss.status).toBe(200);

    const nudgesAfter = await j(await worker.fetch(req("/api/messages/nudges", { headers: H }), TEST_ENV, CTX));
    expect(nudgesAfter.items.some((n: any) => n.message.id === mPrimary)).toBe(false);
  });

  it("maintains denormalized threads and monotonic mod_seq Delta Sync across thread replies and mutations", async () => {
    const baseline = await j(await worker.fetch(req("/api/sync/delta?sinceSeq=0&limit=200", { headers: H }), TEST_ENV, CTX));
    const startSeq = baseline.currentSeq;

    const rootMsgId = `thread-root-${crypto.randomUUID()}@partner.example`;
    const mRoot = await seedInbound({
      from: "cto@partner.example",
      subject: "Architecture Review",
      body: "Initial RFC attached.",
      messageId: rootMsgId,
    });
    const mReply = await seedInbound({
      from: "lead@partner.example",
      subject: "Re: Architecture Review",
      body: "Looks good to ship!",
      inReplyTo: rootMsgId,
    });

    const threadsRes = await j(await worker.fetch(req("/api/threads?limit=20", { headers: H }), TEST_ENV, CTX));
    const archThread = threadsRes.items.find((th: any) => th.id === mRoot);
    expect(archThread).toBeDefined();
    expect(archThread.messageCount).toBe(2);
    expect(archThread.unreadCount).toBe(2);
    expect(archThread.participants.length).toBeGreaterThanOrEqual(2);

    const delta = await j(
      await worker.fetch(req(`/api/sync/delta?sinceSeq=${startSeq}&limit=100`, { headers: H }), TEST_ENV, CTX),
    );
    expect(delta.currentSeq).toBeGreaterThan(startSeq);
    expect(delta.nextSeq).toBe(delta.currentSeq);
    const deltaMsgIds = delta.messages.map((m: any) => m.id);
    expect(deltaMsgIds).toContain(mRoot);
    expect(deltaMsgIds).toContain(mReply);
    expect(delta.threads.some((th: any) => th.id === mRoot && th.messageCount === 2)).toBe(true);
  });

  it("supports Snooze, 365-day scheduled send via Workflows/D1, and MailTimerWorkflow execution", async () => {
    const mSnooze = await seedInbound({
      from: "ops@company.example",
      subject: "Quarterly Renewal",
      body: "Remind me next quarter.",
    });
    // Mark read first so we verify waking resets it to unread!
    await worker.fetch(
      req(`/api/messages/${mSnooze}/read`, {
        method: "PATCH",
        headers: H,
        body: JSON.stringify({ isRead: true }),
      }),
      TEST_ENV,
      CTX,
    );

    const workflowCalls: Array<{ id?: string; params?: unknown }> = [];
    const envWithWf: Env = {
      ...TEST_ENV,
      MAIL_TIMER_WORKFLOW: {
        create: async (opts) => {
          workflowCalls.push(opts);
          return { id: opts.id };
        },
      },
    };

    const snoozeUntil = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const snoozeRes = await worker.fetch(
      req(`/api/messages/${mSnooze}/snooze`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ until: snoozeUntil }),
      }),
      envWithWf,
      CTX,
    );
    expect(snoozeRes.status).toBe(200);
    expect(workflowCalls.some((c) => (c.params as any)?.kind === "snooze_wake")).toBe(true);

    // Hidden from Inbox, visible in folder=snoozed
    const snoozedList = await j(
      await worker.fetch(req("/api/messages?folder=snoozed", { headers: H }), envWithWf, CTX),
    );
    expect(snoozedList.items.some((x: any) => x.id === mSnooze)).toBe(true);

    // Simulate due time arriving and MailTimerWorkflow waking the snoozed email
    const pastIso = new Date(Date.now() - 5_000).toISOString();
    await DB.prepare(`UPDATE messages SET snoozed_until = ?2 WHERE id = ?1`).bind(mSnooze, pastIso).run();

    const wf = new MailTimerWorkflow({}, envWithWf);
    const wakeOutcome = await wf.run(
      { payload: { kind: "snooze_wake", targetId: mSnooze, wakeAt: pastIso } },
      {
        sleepUntil: async () => {},
        do: async (_name, cb) => cb(),
      },
    );
    expect(wakeOutcome.outcome).toBe("woken");

    const afterWake = await j(await worker.fetch(req(`/api/messages/${mSnooze}`, { headers: H }), envWithWf, CTX));
    expect(afterWake.snoozedUntil).toBeUndefined();
    expect(afterWake.isRead).toBe(false);

    // Stage a binary R2 attachment and schedule an email 180 DAYS into the future!
    const stageRes = await worker.fetch(
      req("/api/attachments/stage", {
        method: "PUT",
        headers: {
          "x-mailvault": "1",
          "content-type": "text/plain",
          "x-attachment-filename": "future-contract.txt",
          "x-attachment-type": "text/plain",
        },
        body: "Signed 180 days ahead",
      }),
      envWithWf,
      CTX,
    );
    expect(stageRes.status).toBe(201);
    const staged = await j(stageRes);

    const in180Days = new Date(Date.now() + 180 * 86_400_000).toISOString();
    const schedRes = await worker.fetch(
      req("/api/outbox/schedule", {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          kind: "compose",
          sendAt: in180Days,
          input: {
            fromAddress: aliasAddress,
            to: ["future@partner.example"],
            subject: "180-Day Follow-up",
            text: "Hello from 6 months ago!",
            stagedAttachmentIds: [staged.id],
          },
        }),
      }),
      envWithWf,
      CTX,
    );
    expect(schedRes.status).toBe(201);
    const scheduled = await j(schedRes);
    expect(scheduled.engine).toBe("workflow");
    expect(Date.parse(scheduled.sendAt) - Date.now()).toBeGreaterThan(170 * 86_400_000);

    // Verify staged attachment expiry was automatically extended past the 180-day send date!
    const attRow = await DB.prepare(`SELECT expires_at FROM staged_attachments WHERE id = ?1`)
      .bind(staged.id)
      .first<{ expires_at: string }>();
    expect(Date.parse(attRow!.expires_at)).toBeGreaterThan(Date.parse(scheduled.sendAt));

    // Verify MailTimerWorkflow sleeps until due and executes the scheduled send cleanly
    const sleptUntil: Date[] = [];
    const sendOutcome = await wf.run(
      { payload: { kind: "scheduled_send", targetId: scheduled.id, wakeAt: scheduled.sendAt } },
      {
        sleepUntil: async (_name, ts) => {
          sleptUntil.push(new Date(ts));
        },
        do: async (_name, cb) => cb(),
      },
    );
    expect(sleptUntil).toHaveLength(1);
    expect(sendOutcome.outcome).toBe("sent");
    expect(sentWire.length).toBeGreaterThanOrEqual(1);
  });
});
