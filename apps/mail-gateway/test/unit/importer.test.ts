import { test } from "node:test";
import assert from "node:assert/strict";
import { BlockedHostError, isPublicIp, resolvePublic } from "../../src/importer/guard.js";
import {
  StopJob,
  classifyError,
  planFolders,
  runJob,
  type ClaimedJob,
  type ImportApi,
  type ImportResult,
  type SourceEnvelope,
  type SourceSession,
} from "../../src/importer/runner.js";
import { Importer } from "../../src/importer/loop.js";

test("guard refuses private, loopback, link-local, CGNAT, ULA and mapped addresses", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "100.64.0.9", "169.254.169.254", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "224.0.0.1"]) {
    assert.equal(isPublicIp(ip), false, ip);
  }
  for (const ip of ["142.250.4.108", "8.8.8.8", "2404:6800:4003:c00::6c"]) assert.equal(isPublicIp(ip), true, ip);
});

test("resolvePublic rejects a name that resolves anywhere private (DNS rebinding)", async () => {
  await assert.rejects(
    resolvePublic("imap.evil.example", async () => [
      { address: "142.250.4.108", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]),
    BlockedHostError,
  );
  await assert.rejects(resolvePublic("10.0.0.1"), BlockedHostError);
  assert.equal(
    await resolvePublic("imap.gmail.com", async () => [
      { address: "2404:6800:4003:c00::6c", family: 6 },
      { address: "142.250.4.108", family: 4 },
    ]),
    "142.250.4.108",
  );
});

test("planFolders: INBOX first; Gmail All Mail only; Trash/Junk/Drafts never", () => {
  const gmail = [
    { path: "INBOX", specialUse: null, noselect: false },
    { path: "[Gmail]", specialUse: null, noselect: true },
    { path: "[Gmail]/All Mail", specialUse: "\\All", noselect: false },
    { path: "[Gmail]/Sent Mail", specialUse: "\\Sent", noselect: false },
    { path: "[Gmail]/Trash", specialUse: "\\Trash", noselect: false },
  ];
  assert.deepEqual(planFolders(gmail, "inbox"), [{ path: "INBOX", archive: false }]);
  assert.deepEqual(planFolders(gmail, "all"), [
    { path: "INBOX", archive: false },
    { path: "[Gmail]/All Mail", archive: true },
  ]);
  const generic = [
    { path: "INBOX", specialUse: null, noselect: false },
    { path: "Sent", specialUse: "\\Sent", noselect: false },
    { path: "Projects/2024", specialUse: null, noselect: false },
    { path: "Junk", specialUse: null, noselect: false },
    { path: "Drafts", specialUse: "\\Drafts", noselect: false },
    { path: "Deleted Items", specialUse: null, noselect: false },
  ];
  assert.deepEqual(
    planFolders(generic, "all").map((f) => f.path),
    ["INBOX", "Sent", "Projects/2024"],
  );
});

test("classifyError separates wrong passwords from transient trouble", () => {
  assert.deepEqual(classifyError({ authenticationFailed: true }), { outcome: "failed", code: "auth_failed" });
  assert.deepEqual(classifyError(new Error("[AUTHENTICATIONFAILED] Invalid credentials")), { outcome: "failed", code: "auth_failed" });
  assert.deepEqual(classifyError(Object.assign(new Error("x"), { code: "ETIMEDOUT" })), { outcome: "retry", code: "connect_failed" });
  assert.deepEqual(classifyError(Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" })), { outcome: "failed", code: "host_not_found" });
  assert.deepEqual(classifyError(new BlockedHostError("a", "10.0.0.1")), { outcome: "failed", code: "host_blocked" });
  assert.deepEqual(classifyError(new Error("unable to verify the first certificate")), { outcome: "retry", code: "tls_failed" });
});

// ---- fakes --------------------------------------------------------------------------

type Msg = SourceEnvelope & { body: string };

function fakeSource(folders: Record<string, { uidvalidity: number; msgs: Msg[]; special?: string }>, opened: string[] = []): SourceSession {
  let cur = "";
  return {
    listFolders: async () => Object.entries(folders).map(([path, f]) => ({ path, specialUse: f.special ?? null, noselect: false })),
    open: async (p) => {
      cur = p;
      opened.push(p);
      return { uidvalidity: folders[p]!.uidvalidity };
    },
    searchUids: async () => folders[cur]!.msgs.map((m) => m.uid),
    envelopes: async (uids) => folders[cur]!.msgs.filter((m) => uids.includes(m.uid)),
    raw: async (uid) => Buffer.from(folders[cur]!.msgs.find((m) => m.uid === uid)!.body),
    close: async () => {},
  };
}

function fakeApi(opts: { known?: string[]; limitAfter?: number; stopAfter?: number } = {}) {
  const calls: { progress: unknown[]; messages: Array<{ folder: string; uid: number; archive: boolean }>; finish: unknown[] } = {
    progress: [],
    messages: [],
    finish: [],
  };
  const api: ImportApi = {
    progress: async (p) => {
      calls.progress.push(p);
    },
    known: async (_j, _w, ids) => ids.filter((i) => (opts.known ?? []).includes(i)),
    message: async (_j, _w, pos): Promise<ImportResult> => {
      if (opts.stopAfter !== undefined && calls.messages.length >= opts.stopAfter) throw new StopJob("paused");
      calls.messages.push({ folder: pos.folder, uid: pos.uid, archive: pos.archive });
      return opts.limitAfter !== undefined && calls.messages.length > opts.limitAfter ? "limit" : "stored";
    },
    finish: async (...args) => {
      calls.finish.push(args.slice(2));
    },
  };
  return { api, calls };
}

const job = (over: Partial<ClaimedJob> = {}): ClaimedJob => ({
  id: "job1",
  aliasAddress: "me@exit.example",
  host: "imap.example.com",
  port: 993,
  security: "tls",
  username: "old@example.com",
  password: "pw",
  scope: "all",
  sinceDate: null,
  maxMessages: 1000,
  processed: 0,
  leaseMs: 120000,
  folders: [],
  ...over,
});

const m = (uid: number, over: Partial<Msg> = {}): Msg => ({
  uid,
  size: 100,
  flags: [],
  internalDate: "2021-01-01T00:00:00.000Z",
  messageId: `<m${uid}@x>`,
  body: `Subject: ${uid}\r\n\r\nhi`,
  ...over,
});

const opts = { worker: "w1", maxPerSecond: 0, maxMessageBytes: 1000, batchSize: 2, sleep: async () => {} };

test("runJob imports INBOX then the rest, skips known and oversized, advances cursors and finishes", async () => {
  const src = fakeSource({
    INBOX: { uidvalidity: 1, msgs: [m(1), m(2, { size: 5000 }), m(3)] },
    Archive: { uidvalidity: 9, msgs: [m(10), m(11, { messageId: "<m1@x>" })] },
  });
  const { api, calls } = fakeApi({ known: ["<m11@x>", "<m1@x>"] });
  // <m1@x> is "known" only once INBOX stored it — model that: known list includes it, but
  // INBOX's batch asked first; the fake treats it as known everywhere, so uid 1 is skipped.
  const r = await runJob(job(), src, api, opts);
  assert.equal(r, "done");
  assert.deepEqual(calls.messages, [
    { folder: "INBOX", uid: 3, archive: false },
    { folder: "Archive", uid: 10, archive: true },
  ]);
  const inboxCursor = calls.progress.filter((p) => (p as { folder: string; lastUid?: number }).folder === "INBOX" && (p as { lastUid?: number }).lastUid);
  assert.deepEqual(inboxCursor.map((p) => (p as { lastUid: number }).lastUid), [2, 3]);
  assert.ok(calls.progress.some((p) => (p as { skippedLarge?: number }).skippedLarge === 1));
  assert.deepEqual(calls.finish, [["done"]]);
});

test("runJob resumes after the saved cursor, and a changed UIDVALIDITY starts over", async () => {
  const src = fakeSource({ INBOX: { uidvalidity: 5, msgs: [m(1), m(2), m(3)] } });
  const a = fakeApi();
  await runJob(job({ scope: "inbox", folders: [{ folder: "INBOX", uidvalidity: 5, lastUid: 2 }] }), src, a.api, opts);
  assert.deepEqual(a.calls.messages.map((x) => x.uid), [3]);
  const b = fakeApi();
  await runJob(job({ scope: "inbox", folders: [{ folder: "INBOX", uidvalidity: 4, lastUid: 2 }] }), src, b.api, opts);
  assert.deepEqual(b.calls.messages.map((x) => x.uid), [1, 2, 3]);
});

test("runJob stops at the message cap and reports limit_reached", async () => {
  const src = fakeSource({ INBOX: { uidvalidity: 1, msgs: [m(1), m(2), m(3)] } });
  const { api, calls } = fakeApi({ limitAfter: 1 });
  assert.equal(await runJob(job({ scope: "inbox" }), src, api, opts), "limit");
  assert.deepEqual(calls.finish, [["done", "limit_reached"]]);
});

test("Importer.execute: a pause (409 STOP) ends quietly; a bad password finishes failed and closes the source", async () => {
  let closed = 0;
  const src = fakeSource({ INBOX: { uidvalidity: 1, msgs: [m(1), m(2)] } });
  const stopApi = fakeApi({ stopAfter: 1 });
  const imp = new Importer({
    claim: async () => null,
    api: stopApi.api,
    open: async () => ({ ...src, close: async () => void (closed += 1) }),
    worker: "w1",
    concurrency: 1,
    pollMs: 60000,
    maxPerSecond: 50,
    maxMessageBytes: 1000,
  });
  assert.equal(await imp.execute(job({ scope: "inbox" })), "stopped");
  assert.deepEqual(stopApi.calls.finish, []);
  assert.equal(closed, 1);

  const authApi = fakeApi();
  const imp2 = new Importer({
    claim: async () => null,
    api: authApi.api,
    open: async () => {
      throw Object.assign(new Error("Authentication failed"), { authenticationFailed: true });
    },
    worker: "w1",
    concurrency: 1,
    pollMs: 60000,
    maxPerSecond: 50,
    maxMessageBytes: 1000,
  });
  const j = job();
  assert.equal(await imp2.execute(j), "auth_failed");
  assert.deepEqual(authApi.calls.finish, [["failed", "auth_failed", "auth_failed"]]);
  assert.equal(j.password, "", "plaintext dropped after the job");
});

test("Importer.tick claims up to its concurrency", async () => {
  let claims = 0;
  const imp = new Importer({
    claim: async () => (claims++ < 5 ? job({ id: `j${claims}`, scope: "inbox" }) : null),
    api: fakeApi().api,
    open: async () => fakeSource({ INBOX: { uidvalidity: 1, msgs: [] } }),
    worker: "w1",
    concurrency: 2,
    pollMs: 60000,
    maxPerSecond: 50,
    maxMessageBytes: 1000,
  });
  await imp.tick();
  assert.equal(claims, 2);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(imp.stats().completed, 2);
});
