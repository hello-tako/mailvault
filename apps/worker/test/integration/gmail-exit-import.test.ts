import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { newId } from "../../src/lib/util";
import { signRequest } from "../../src/gateway/signing";
import { sweepImportCredentials, validateSourceHost, rawHeader, addressOf } from "../../src/import/jobs";
import { getTestBindings, type TestBindings } from "./_mf";

/*
 * Gmail-exit importer, end to end through the Worker's fetch handler: the owner starts a job
 * (password sealed, never echoed), a gateway worker claims it over the signed API, posts
 * messages (deduped by Message-ID, original dates kept, flags mapped, archived outside INBOX),
 * resumes from the folder cursor after a lost lease, and the credential is wiped on finish,
 * on cancel, on an auth failure and after a week of inactivity.
 */

const SECRET = "test-gateway-secret-0123456789abcdef0123456789";
const ALIAS = "me@exit.example";
let bindings: TestBindings;
let ENV: Env;
let DB: D1Database;
let aliasId = "";
const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

async function gw(path: string, body?: unknown, raw?: Uint8Array) {
  const url = new URL(`http://localhost${path}`);
  const payload = raw ?? new TextEncoder().encode(JSON.stringify(body ?? {}));
  const sig = await signRequest(SECRET, "POST", url, payload);
  return worker.fetch(
    new Request(url, {
      method: "POST",
      body: payload,
      headers: {
        "x-mv-gw-timestamp": sig.timestamp,
        "x-mv-gw-nonce": sig.nonce,
        "x-mv-gw-signature": sig.signature,
        "content-type": raw ? "message/rfc822" : "application/json",
      },
    }),
    ENV,
    CTX,
  );
}

function api(path: string, init: RequestInit = {}) {
  return worker.fetch(
    new Request(`http://localhost${path}`, {
      ...init,
      headers: { origin: "http://localhost", "x-mailvault": "1", "content-type": "application/json", ...(init.headers ?? {}) },
    }),
    ENV,
    CTX,
  );
}

function eml(subject: string, messageId: string, date = "Tue, 03 Mar 2020 10:00:00 +0000") {
  return new TextEncoder().encode(
    [
      `Return-Path: <billing@shop.example>`,
      `From: Shop <billing@shop.example>`,
      `To: old@gmail.example`,
      `Subject: ${subject}`,
      `Date: ${date}`,
      `Message-ID: <${messageId}>`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      `Body of ${subject}`,
      "",
    ].join("\r\n"),
  );
}

async function startJob(extra: Record<string, unknown> = {}) {
  const res = await api("/api/import/jobs", {
    method: "POST",
    body: JSON.stringify({
      aliasId,
      provider: "imap",
      host: "imap.fastmail.example",
      port: 993,
      username: "old@fastmail.example",
      password: "source-pass-123",
      scope: "all",
      ...extra,
    }),
  });
  return res;
}

async function claim(workerId = "vps01:1") {
  const res = await gw("/gw/v1/import/claim", { worker: workerId });
  expect(res.status).toBe(200);
  return ((await res.json()) as { job: null | Record<string, unknown> & { id: string; password: string; folders: Array<{ folder: string; lastUid: number }> } }).job;
}

async function post(jobId: string, folder: string, uid: number, raw: Uint8Array, opts: { flags?: string; archive?: boolean; worker?: string; internalDate?: string } = {}) {
  const q = new URLSearchParams({ jobId, worker: opts.worker ?? "vps01:1", folder, uid: String(uid) });
  if (opts.flags) q.set("flags", opts.flags);
  if (opts.archive) q.set("archive", "1");
  if (opts.internalDate) q.set("internalDate", opts.internalDate);
  return gw(`/gw/v1/import/message?${q.toString()}`, undefined, raw);
}

beforeAll(async () => {
  bindings = await getTestBindings();
  ENV = bindings.env as unknown as Env;
  DB = bindings.db;
  ENV.GATEWAY_SHARED_SECRET = SECRET;
});

afterAll(async () => {
  await bindings?.dispose();
});

beforeEach(async () => {
  for (const t of ["import_job_folders", "import_jobs", "message_labels", "labels", "messages", "messages_fts", "aliases", "domains", "rate_limits"]) {
    await DB.prepare(`DELETE FROM ${t}`).run().catch(() => undefined);
  }
  const domainId = newId();
  aliasId = newId();
  await DB.prepare(
    `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status)
     VALUES (?1, ?2, 'exit.example', 'active', 'full', 'READY', 'ENABLED')`,
  )
    .bind(domainId, `zone-${domainId.slice(0, 8)}`)
    .run();
  await DB.prepare(`INSERT INTO aliases (id, domain_id, local_part, address, status) VALUES (?1, ?2, 'me', ?3, 'ACTIVE')`)
    .bind(aliasId, domainId, ALIAS)
    .run();
});

describe("source validation", () => {
  it("accepts public host names and refuses IPs, localhost and private suffixes", () => {
    expect(validateSourceHost("IMAP.Fastmail.com.")).toBe("imap.fastmail.com");
    for (const bad of ["127.0.0.1", "10.0.0.1", "localhost", "mail.local", "imap.corp", "[::1]", "nas", "imap.internal"]) {
      expect(() => validateSourceHost(bad)).toThrow();
    }
  });

  it("reads headers and addresses from raw mail", () => {
    const raw = eml("Hi", "abc@x");
    expect(rawHeader(raw, "Message-ID")).toBe("<abc@x>");
    expect(addressOf(rawHeader(raw, "From"))).toBe("billing@shop.example");
  });
});

describe("owner API", () => {
  it("seals the password, never echoes it, and rejects plaintext ports", async () => {
    const res = await startJob();
    expect(res.status).toBe(201);
    const text = await res.text();
    expect(text).not.toContain("source-pass-123");
    const { job } = JSON.parse(text) as { job: { id: string; credentialHeld: boolean; status: string } };
    expect(job.status).toBe("queued");
    expect(job.credentialHeld).toBe(true);
    const row = await DB.prepare(`SELECT credential_enc FROM import_jobs WHERE id = ?`).bind(job.id).first<{ credential_enc: string }>();
    expect(row!.credential_enc.startsWith("v1.")).toBe(true);
    expect(row!.credential_enc).not.toContain("source-pass");

    const list = await (await api("/api/import/jobs")).text();
    expect(list).not.toContain("source-pass-123");
    expect(list).not.toContain("credential_enc");

    expect((await startJob({ port: 110, username: "x@y.example" })).status).toBe(400);
    expect((await startJob({ host: "192.168.1.5", username: "z@y.example" })).status).toBe(400);
    // Same source + alias twice while open = conflict.
    expect((await startJob()).status).toBe(409);
  });

  it("uses the Gmail preset host whatever the client sends", async () => {
    const res = await startJob({ provider: "gmail", host: "evil.example", username: "me@gmail.com", password: "abcd efgh ijkl mnop" });
    expect(res.status).toBe(201);
    const { job } = (await res.json()) as { job: { host: string; port: number } };
    expect(job.host).toBe("imap.gmail.com");
    expect(job.port).toBe(993);
    const claimed = await claim();
    expect(claimed!.password).toBe("abcdefghijklmnop");
  });

  it("reports availability", async () => {
    const res = await api("/api/import/status");
    expect(((await res.json()) as { available: boolean }).available).toBe(true);
  });
});

describe("gateway importer flow", () => {
  it("claims, imports with dedupe, keeps dates and flags, finishes and wipes the credential", async () => {
    const { job } = (await (await startJob()).json()) as { job: { id: string } };
    const claimed = await claim();
    expect(claimed!.id).toBe(job.id);
    expect(claimed!.password).toBe("source-pass-123");
    // Only one worker at a time.
    expect(await claim("vps01:2")).toBeNull();

    expect((await gw("/gw/v1/import/progress", { jobId: job.id, worker: "vps01:1", folder: "INBOX", uidvalidity: 7, folderTotal: 3 })).status).toBe(200);
    expect((await gw("/gw/v1/import/progress", { jobId: job.id, worker: "vps01:1", folder: "Archive", uidvalidity: 9, folderTotal: 1 })).status).toBe(200);

    const r1 = await post(job.id, "INBOX", 1, eml("Invoice 2020", "inv-1@shop.example"), { flags: "seen,flagged", internalDate: "2020-03-03T10:00:00.000Z" });
    expect(((await r1.json()) as { result: string }).result).toBe("stored");
    const r2 = await post(job.id, "INBOX", 2, eml("Unread", "unread-2@shop.example"));
    expect(((await r2.json()) as { result: string }).result).toBe("stored");
    // Same Message-ID from another folder (Gmail labels) = skipped.
    const r3 = await post(job.id, "Archive", 5, eml("Invoice 2020", "inv-1@shop.example"), { archive: true });
    expect(((await r3.json()) as { result: string }).result).toBe("duplicate");

    const known = await gw("/gw/v1/import/known", { jobId: job.id, worker: "vps01:1", messageIds: ["<inv-1@shop.example>", "<nope@x>"] });
    expect(((await known.json()) as { known: string[] }).known).toEqual(["<inv-1@shop.example>"]);

    const rows = await DB.prepare(
      `SELECT subject, received_at, is_read, starred, archived, direction FROM messages WHERE alias_id = ? ORDER BY received_at`,
    )
      .bind(aliasId)
      .all<{ subject: string; received_at: string; is_read: number; starred: number; archived: number }>();
    expect(rows.results.length).toBe(2);
    const inv = rows.results.find((r) => r.subject === "Invoice 2020")!;
    expect(inv.received_at.startsWith("2020-03-03")).toBe(true);
    expect(inv.is_read).toBe(1);
    expect(inv.starred).toBe(1);
    expect(inv.archived).toBe(0);
    expect(rows.results.find((r) => r.subject === "Unread")!.is_read).toBe(0);
    const labelled = await DB.prepare(
      `SELECT COUNT(*) AS n FROM message_labels ml JOIN labels l ON l.id = ml.label_id WHERE l.name LIKE 'Imported · %'`,
    ).first<{ n: number }>();
    expect(labelled!.n).toBe(2);

    const mid = (await (await api(`/api/import/jobs/${job.id}`)).json()) as { job: { imported: number; skippedDuplicate: number; total: number; active: boolean; folders: unknown[] } };
    expect(mid.job.imported).toBe(2);
    expect(mid.job.skippedDuplicate).toBe(1);
    expect(mid.job.total).toBe(4);
    expect(mid.job.active).toBe(true);

    const fin = await gw("/gw/v1/import/finish", { jobId: job.id, worker: "vps01:1", outcome: "done" });
    expect(((await fin.json()) as { status: string }).status).toBe("done");
    const done = await DB.prepare(`SELECT status, credential_enc, credential_wiped_at FROM import_jobs WHERE id = ?`).bind(job.id).first<{ status: string; credential_enc: string | null; credential_wiped_at: string | null }>();
    expect(done!.status).toBe("done");
    expect(done!.credential_enc).toBeNull();
    expect(done!.credential_wiped_at).not.toBeNull();
    expect(await claim()).toBeNull();
  });

  it("resumes from the folder cursor after a lost lease, and a new UIDVALIDITY resets it", async () => {
    const { job } = (await (await startJob()).json()) as { job: { id: string } };
    await claim("vps01:1");
    await gw("/gw/v1/import/progress", { jobId: job.id, worker: "vps01:1", folder: "INBOX", uidvalidity: 7, folderTotal: 10 });
    await post(job.id, "INBOX", 4, eml("One", "one@x.example"));
    await gw("/gw/v1/import/progress", { jobId: job.id, worker: "vps01:1", folder: "INBOX", lastUid: 6 });
    // The worker dies: expire its lease.
    await DB.prepare(`UPDATE import_jobs SET lease_expires_at = 1 WHERE id = ?`).bind(job.id).run();
    const again = await claim("vps01:2");
    expect(again!.id).toBe(job.id);
    expect(again!.folders).toEqual([{ folder: "INBOX", uidvalidity: 7, lastUid: 6 }]);
    // The old worker is fenced off.
    expect((await post(job.id, "INBOX", 7, eml("Late", "late@x.example"))).status).toBe(409);
    await gw("/gw/v1/import/progress", { jobId: job.id, worker: "vps01:2", folder: "INBOX", uidvalidity: 8 });
    const f = await DB.prepare(`SELECT last_uid, uidvalidity FROM import_job_folders WHERE job_id = ?`).bind(job.id).first<{ last_uid: number; uidvalidity: number }>();
    expect(f).toEqual({ last_uid: 0, uidvalidity: 8 });
  });

  it("pause stops the worker; cancel wipes; auth failure wipes and resume needs the password", async () => {
    const { job } = (await (await startJob()).json()) as { job: { id: string } };
    await claim();
    expect((await api(`/api/import/jobs/${job.id}/pause`, { method: "POST", body: "{}" })).status).toBe(200);
    const stopped = await gw("/gw/v1/import/progress", { jobId: job.id, worker: "vps01:1" });
    expect(stopped.status).toBe(409);
    expect(((await stopped.json()) as { status: string }).status).toBe("paused");
    expect((await api(`/api/import/jobs/${job.id}/resume`, { method: "POST", body: "{}" })).status).toBe(200);

    await claim();
    await gw("/gw/v1/import/finish", { jobId: job.id, worker: "vps01:1", outcome: "retry", errorCode: "auth_failed" });
    const failed = await DB.prepare(`SELECT status, credential_enc, error_code FROM import_jobs WHERE id = ?`).bind(job.id).first<{ status: string; credential_enc: string | null; error_code: string }>();
    expect(failed).toEqual({ status: "failed", credential_enc: null, error_code: "auth_failed" });
    const noPw = await api(`/api/import/jobs/${job.id}/resume`, { method: "POST", body: "{}" });
    expect(noPw.status).toBe(400);
    const withPw = await api(`/api/import/jobs/${job.id}/resume`, { method: "POST", body: JSON.stringify({ password: "new-pass" }) });
    expect(withPw.status).toBe(200);
    expect((await claim())!.password).toBe("new-pass");

    const cancel = await api(`/api/import/jobs/${job.id}`, { method: "DELETE" });
    expect(cancel.status).toBe(200);
    const c = await DB.prepare(`SELECT status, credential_enc FROM import_jobs WHERE id = ?`).bind(job.id).first<{ status: string; credential_enc: string | null }>();
    expect(c).toEqual({ status: "cancelled", credential_enc: null });
  });

  it("retries transient failures with back-off, then gives up", async () => {
    const { job } = (await (await startJob()).json()) as { job: { id: string } };
    await claim();
    const r = await gw("/gw/v1/import/finish", { jobId: job.id, worker: "vps01:1", outcome: "retry", errorCode: "connect_failed" });
    expect(((await r.json()) as { status: string }).status).toBe("queued");
    // Backed off: not claimable yet.
    expect(await claim()).toBeNull();
    await DB.prepare(`UPDATE import_jobs SET attempts = 4, lease_expires_at = 1 WHERE id = ?`).bind(job.id).run();
    await claim();
    const last = await gw("/gw/v1/import/finish", { jobId: job.id, worker: "vps01:1", outcome: "retry", errorCode: "connect_failed" });
    expect(((await last.json()) as { status: string }).status).toBe("failed");
  });

  it("sweeps credentials untouched for 7 days", async () => {
    const { job } = (await (await startJob()).json()) as { job: { id: string } };
    await DB.prepare(`UPDATE import_jobs SET status = 'paused', updated_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).bind(job.id).run();
    expect(await sweepImportCredentials(DB)).toBe(1);
    const row = await DB.prepare(`SELECT status, credential_enc, error_code FROM import_jobs WHERE id = ?`).bind(job.id).first();
    expect(row).toEqual({ status: "failed", credential_enc: null, error_code: "expired" });
  });

  it("refuses unsigned importer calls", async () => {
    const res = await worker.fetch(
      new Request("http://localhost/gw/v1/import/claim", { method: "POST", body: JSON.stringify({ worker: "x" }) }),
      ENV,
      CTX,
    );
    expect(res.status).toBe(401);
  });
});

describe("setup wizard activity", () => {
  it("reports success per protocol and the latest failure", async () => {
    const created = (await (
      await api("/api/gateway/app-passwords", { method: "POST", body: JSON.stringify({ aliasId, label: "Gmail app" }) })
    ).json()) as { password: { id: string }; secret: string };
    const read = async () =>
      ((await (await api(`/api/gateway/app-passwords/${created.password.id}/activity`)).json()) as {
        activity: { imap: { ok: boolean }; smtp: { ok: boolean }; lastFailure: { outcome: string } | null };
      }).activity;
    let a = await read();
    expect(a.imap.ok).toBe(false);
    expect(a.lastFailure).toBeNull();
    await gw("/gw/v1/auth", { username: ALIAS, password: "wrong wrong wrong", proto: "imap", remoteIp: "198.51.100.9", client: "t" });
    a = await read();
    expect(a.lastFailure?.outcome).toBe("bad_password");
    await gw("/gw/v1/auth", { username: ALIAS, password: created.secret, proto: "imap", remoteIp: "198.51.100.9", client: "t" });
    a = await read();
    expect(a.imap.ok).toBe(true);
    expect(a.smtp.ok).toBe(false);
    expect(a.lastFailure).toBeNull();
    expect((await api(`/api/gateway/app-passwords/nope/activity`)).status).toBe(404);
  });
});
