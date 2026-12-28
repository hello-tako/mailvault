/**
 * End to end: a real MailVault Worker under `wrangler dev` (local D1 + R2 + queues + Durable
 * Object), this gateway in-process, and real clients — imapflow for IMAP, nodemailer for SMTP.
 *
 * Needs the worker's dependencies installed (apps/worker/node_modules) and openssl. Set
 * MV_WORKER_DIR to point elsewhere. Skipped with a message when wrangler is not available.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { loadConfig } from "../../src/config.js";
import { startGateway, type Gateway } from "../../src/main.js";
import { Importer } from "../../src/importer/loop.js";
import { openSource } from "../../src/importer/source.js";
import { WorkerApi } from "../../src/api.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const WORKER_DIR = process.env.MV_WORKER_DIR ?? path.resolve(here, "../../../../worker");
const WEB_DIST = path.resolve(WORKER_DIR, "../web/dist");
const WRANGLER = path.join(WORKER_DIR, "node_modules/.bin/wrangler");
const SECRET = "e2e-gateway-secret-0123456789abcdef-0123456789";
const PORT = Number(process.env.MV_E2E_WORKER_PORT ?? 8799);
const BASE = `http://127.0.0.1:${PORT}`;
const ALIAS = "phone-e2e@gw-e2e.example";
const P = { imaps: 19930, imap: 19143, smtps: 19465, submission: 19587, health: 18025 };

const available = existsSync(WRANGLER);
let tmp = "";
let worker: ChildProcess | null = null;
let gateway: Gateway | null = null;
let appPassword = "";
let workerLog = "";

/** wrangler talks to its local workerd over 127.0.0.1; an HTTP(S)_PROXY in the environment breaks that. */
function wranglerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" };
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) delete env[k];
  return env;
}

function run(args: string[]): void {
  const res = spawnSync(WRANGLER, args, { cwd: WORKER_DIR, encoding: "utf8", env: wranglerEnv() });
  if (res.status !== 0) throw new Error(`wrangler ${args.join(" ")} failed:\n${res.stdout}\n${res.stderr}`);
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs: number, what: string): Promise<T> {
  const start = Date.now();
  let last: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ""}\n--- worker log tail ---\n${workerLog.slice(-3000)}`);
}

async function deliver(subject: string, body = "Hello from the e2e test", from = "news@shop-e2e.example"): Promise<void> {
  const raw = [
    `From: Shop <${from}>`,
    `To: ${ALIAS}`,
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${Math.random().toString(36).slice(2)}@shop-e2e.example>`,
    "MIME-Version: 1.0",
    'Content-Type: multipart/alternative; boundary="b1"',
    "",
    "--b1",
    "Content-Type: text/plain; charset=utf-8",
    "",
    body,
    "--b1",
    "Content-Type: text/html; charset=utf-8",
    "",
    `<p>${body}</p>`,
    "--b1--",
    "",
  ].join("\r\n");
  const q = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(ALIAS)}`;
  let res = await fetch(`${BASE}/cdn-cgi/local/email?${q}`, { method: "POST", body: raw });
  if (res.status === 404) res = await fetch(`${BASE}/cdn-cgi/handler/email?${q}`, { method: "POST", body: raw });
  assert.ok(res.ok, `email handler answered ${res.status}: ${await res.text()}`);
}

function imap(): ImapFlow {
  return quiet(new ImapFlow({
    host: "127.0.0.1",
    port: P.imaps,
    secure: true,
    tls: { rejectUnauthorized: false },
    auth: { user: ALIAS, pass: appPassword },
    logger: false,
  }));
}

/** A client the server hangs up on emits "error"; unhandled, that would fail the run. */
function quiet(c: ImapFlow): ImapFlow {
  c.on("error", () => undefined);
  return c;
}

process.on("unhandledRejection", (err) => console.error("unhandledRejection", err));

describe("gateway against a local MailVault worker", { skip: available ? false : `wrangler not installed at ${WRANGLER}` }, () => {
  before(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mvgw-e2e-"));
    const state = path.join(tmp, "state");
    spawnSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost",
      "-keyout", path.join(tmp, "key.pem"), "-out", path.join(tmp, "cert.pem"),
    ]);
    if (!existsSync(path.join(WEB_DIST, "index.html"))) {
      mkdirSync(WEB_DIST, { recursive: true });
      writeFileSync(path.join(WEB_DIST, "index.html"), "<!doctype html><title>e2e</title>");
    }
    run(["d1", "migrations", "apply", "mail-vault-db", "--local", "--config", "wrangler.dev.jsonc", "--persist-to", state]);
    const seed = path.join(tmp, "seed.sql");
    writeFileSync(
      seed,
      `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, routing_status, catch_all_status, conflict_type, sending_status, created_at, updated_at)
       VALUES ('dom-e2e', 'zone-e2e', 'gw-e2e.example', 'active', 'full', 'READY', 'READY', 'OURS', 'NONE', 'ENABLED', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
       INSERT INTO aliases (id, domain_id, local_part, address, status, created_at, updated_at)
       VALUES ('alias-e2e', 'dom-e2e', 'phone-e2e', '${ALIAS}', 'ACTIVE', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
       INSERT INTO aliases (id, domain_id, local_part, address, status, created_at, updated_at)
       VALUES ('alias-import', 'dom-e2e', 'moved-e2e', 'moved-e2e@gw-e2e.example', 'ACTIVE', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
       -- The Screener (migration 0041) is on for a fresh mailbox: the owner already let the shop in.
       INSERT INTO sender_decisions (id, scope, value, decision, source, created_at, updated_at)
       VALUES ('dec-e2e', 'address', 'news@shop-e2e.example', 'allow', 'user', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');`,
    );
    run(["d1", "execute", "mail-vault-db", "--local", "--config", "wrangler.dev.jsonc", "--persist-to", state, "--file", seed]);

    // A worker left over from an earlier, interrupted run would serve stale data.
    const stale = await fetch(`${BASE}/api/health`).then(() => true).catch(() => false);
    assert.ok(!stale, `port ${PORT} is already in use; stop the old wrangler dev first`);
    worker = spawn(
      WRANGLER,
      [
        "dev", "--config", "wrangler.dev.jsonc", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", state,
        "--var", `GATEWAY_SHARED_SECRET:${SECRET}`, "--var", `APP_ORIGIN:${BASE}`, "--show-interactive-dev-session=false",
      ],
      { cwd: WORKER_DIR, env: wranglerEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true },
    );
    worker.stdout?.on("data", (d: Buffer) => (workerLog += d.toString()));
    worker.stderr?.on("data", (d: Buffer) => (workerLog += d.toString()));
    await waitFor(async () => (await fetch(`${BASE}/api/health`)).ok, 90_000, "wrangler dev");

    const created = await fetch(`${BASE}/api/gateway/app-passwords`, {
      method: "POST",
      headers: { origin: BASE, "x-mailvault": "1", "content-type": "application/json" },
      body: JSON.stringify({ aliasId: "alias-e2e", label: "e2e" }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    appPassword = ((await created.json()) as { secret: string }).secret;

    await deliver("Welcome to MailVault");
    await deliver("Second message");

    const cfg = loadConfig({
      GW_MODE: "live",
      GW_API_BASE: BASE,
      GW_SHARED_SECRET: SECRET,
      GW_TLS_CERT: path.join(tmp, "cert.pem"),
      GW_TLS_KEY: path.join(tmp, "key.pem"),
      GW_BIND: "127.0.0.1",
      GW_IMAPS_PORT: String(P.imaps),
      GW_IMAP_PORT: String(P.imap),
      GW_SMTPS_PORT: String(P.smtps),
      GW_SUBMISSION_PORT: String(P.submission),
      GW_HEALTH_PORT: String(P.health),
      GW_POLL_INTERVAL_MS: "2000",
      GW_LOG_LEVEL: "warn",
    });
    gateway = await startGateway(cfg);
    // Both messages committed (the ingest queue is asynchronous).
    await waitFor(async () => {
      const c = imap();
      await c.connect();
      const st = await c.status("INBOX", { messages: true });
      await c.logout();
      return ((st && st.messages) || 0) >= 2;
    }, 60_000, "two messages in INBOX");
  });

  after(async () => {
    await gateway?.stop().catch(() => undefined);
    // wrangler spawns workerd; kill the whole process group.
    const pid = worker?.pid;
    if (pid) {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        /* gone */
      }
      await new Promise((r) => setTimeout(r, 800));
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }
  });

  test("health page reports ok", async () => {
    const res = await fetch(`http://127.0.0.1:${P.health}/health`);
    const body = (await res.json()) as { status: string };
    assert.equal(body.status, "ok", JSON.stringify(body));
  });

  test("rejects a wrong password and plaintext login without STARTTLS", async () => {
    const bad = quiet(new ImapFlow({ host: "127.0.0.1", port: P.imaps, secure: true, tls: { rejectUnauthorized: false }, auth: { user: ALIAS, pass: "aaaa bbbb cccc dddd" }, logger: false }));
    await assert.rejects(bad.connect());
    const plain = quiet(new ImapFlow({ host: "127.0.0.1", port: P.imap, secure: false, doSTARTTLS: false, auth: { user: ALIAS, pass: appPassword }, logger: false }));
    await assert.rejects(plain.connect());
  });

  test("STARTTLS on 143 works", async () => {
    const c = quiet(new ImapFlow({ host: "127.0.0.1", port: P.imap, secure: false, doSTARTTLS: true, tls: { rejectUnauthorized: false }, auth: { user: ALIAS, pass: appPassword }, logger: false }));
    await c.connect();
    assert.ok(c.secureConnection);
    await c.logout();
  });

  test("lists special-use mailboxes and fetches structure, envelope and source", async () => {
    const c = imap();
    await c.connect();
    const list = await c.list();
    const byPath = Object.fromEntries(list.map((m) => [m.path, m]));
    assert.equal(byPath["Sent"]?.specialUse, "\\Sent");
    assert.equal(byPath["Trash"]?.specialUse, "\\Trash");
    assert.equal(byPath["Junk"]?.specialUse, "\\Junk");
    assert.equal(byPath["Archive"]?.specialUse, "\\Archive");
    const lock = await c.getMailboxLock("INBOX");
    try {
      const msgs = [];
      for await (const m of c.fetch("1:*", { uid: true, flags: true, envelope: true, bodyStructure: true, size: true, internalDate: true })) msgs.push(m);
      assert.equal(msgs.length, 2);
      assert.equal(msgs[0]!.envelope?.subject, "Welcome to MailVault");
      assert.equal(msgs[0]!.envelope?.from?.[0]?.address, "news@shop-e2e.example");
      assert.equal(msgs[0]!.bodyStructure?.type, "multipart/alternative");
      assert.equal(msgs[0]!.bodyStructure?.childNodes?.length, 2);
      assert.ok(!msgs[0]!.flags?.has("\\Seen"));
      const one = await c.fetchOne(String(msgs[0]!.seq), { source: true, bodyParts: ["1"] }, {});
      assert.ok(one && one.source?.toString().includes("Subject: Welcome to MailVault"));
      assert.equal(one && one.bodyParts?.get("1")?.toString().trim(), "Hello from the e2e test");
      await c.messageFlagsAdd(String(msgs[0]!.seq), ["\\Seen"]);
      const flags = await c.fetchOne(String(msgs[0]!.seq), { flags: true });
      assert.ok(flags && flags.flags?.has("\\Seen"));
    } finally {
      lock.release();
    }
    await c.logout();
  });

  test("flags, search and move write MailVault state", async () => {
    const c = imap();
    await c.connect();
    const lock = await c.getMailboxLock("INBOX");
    try {
      await c.messageFlagsAdd("2", ["\\Flagged"]);
      const found = await c.search({ flagged: true });
      assert.deepEqual(found, [2]);
      const subj = await c.search({ subject: "second" });
      assert.deepEqual(subj, [2]);
      const res = await c.messageMove("2", "Archive");
      assert.ok(res && res.uidMap && res.uidMap.size === 1);
    } finally {
      lock.release();
    }
    const st = await c.status("Archive", { messages: true });
    assert.equal(st && st.messages, 1);
    const inbox = await c.status("INBOX", { messages: true });
    assert.equal(inbox && inbox.messages, 1);
    await c.logout();
  });

  test("IDLE announces new mail", async () => {
    const c = imap();
    await c.connect();
    await c.mailboxOpen("INBOX");
    const got = new Promise<number>((resolve) => c.on("exists", (d: { count: number }) => resolve(d.count)));
    void c.idle().catch(() => undefined); // enters IDLE; the promise settles only when IDLE ends
    await new Promise((r) => setTimeout(r, 500));
    await deliver("Pushed while idling");
    const count = await Promise.race([got, new Promise<number>((_, rej) => setTimeout(() => rej(new Error("no EXISTS within 30s")), 30_000))]);
    assert.ok(count >= 2);
    await c.logout();
  });

  test("SMTP submission sends as the alias and lands in Sent", async () => {
    const transport = nodemailer.createTransport({
      host: "127.0.0.1",
      port: P.smtps,
      secure: true,
      tls: { rejectUnauthorized: false },
      auth: { user: ALIAS, pass: appPassword },
    });
    const info = await transport.sendMail({ from: ALIAS, to: "friend@example.net", subject: "From my phone", text: "Hi!" });
    assert.match(info.response, /^250/);
    await assert.rejects(
      transport.sendMail({ from: "someone-else@gw-e2e.example", to: "friend@example.net", subject: "spoof", text: "x" }),
      /550/,
    );
    const starttls = nodemailer.createTransport({
      host: "127.0.0.1",
      port: P.submission,
      secure: false,
      requireTLS: true,
      tls: { rejectUnauthorized: false },
      auth: { user: ALIAS, pass: appPassword },
    });
    await starttls.verify();
    const c = imap();
    await c.connect();
    const st = await c.status("Sent", { messages: true });
    assert.equal(st && st.messages, 1);
    await c.logout();
  });

  test("mail held in the Screener (or an alias's firewall lane) never reaches IMAP", async () => {
    const c = imap();
    await c.connect();
    const before = await c.status("INBOX", { messages: true });
    await deliver("A first-time sender", "Hello from someone new", "hello@stranger-e2e.example");
    await waitFor(async () => {
      const res = await fetch(`${BASE}/api/screener`, { headers: { origin: BASE } });
      const body = (await res.json()) as { totalMessages: number };
      return body.totalMessages >= 1;
    }, 30_000, "the stranger's mail held in the Screener");
    const after = await c.status("INBOX", { messages: true });
    assert.equal(after && after.messages, before && before.messages);
    await c.logout();
  });

  test("Gmail-exit importer copies every folder from an IMAP source into another alias, once", async () => {
    // The source is this gateway itself (alias-e2e over IMAPS); the target is alias-import.
    const headers = { origin: BASE, "x-mailvault": "1", "content-type": "application/json" };
    const start = async () => {
      const res = await fetch(`${BASE}/api/import/jobs`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          aliasId: "alias-import",
          provider: "imap",
          host: "imap.e2e-source.example",
          port: 993,
          username: ALIAS,
          password: appPassword,
          scope: "all",
        }),
      });
      assert.equal(res.status, 201, await res.clone().text());
      return ((await res.json()) as { job: { id: string } }).job.id;
    };
    const api = new WorkerApi(BASE, SECRET);
    const importer = new Importer({
      claim: (w, n) => api.importClaim(w, n),
      api: api.importApi(),
      // Test-only: the "public" host is our local gateway on its test port.
      open: (job) => openSource({ ...job, port: P.imaps }, { unsafeTestAddress: "127.0.0.1", unsafeTestTls: true }),
      worker: "e2e:1",
      concurrency: 1,
      pollMs: 60_000,
      maxPerSecond: 20,
      maxMessageBytes: 25 * 1024 * 1024,
    });
    type Job = { status: string; imported: number; skippedDuplicate: number; credentialHeld: boolean; errorCode: string | null };
    const read = async (id: string) => ((await (await fetch(`${BASE}/api/import/jobs/${id}`, { headers })).json()) as { job: Job }).job;

    const first = await start();
    await importer.tick();
    const done = await waitFor(async () => {
      const j = await read(first);
      return j.status === "done" || j.status === "failed" ? j : null;
    }, 60_000, "first import to finish");
    assert.equal(done.status, "done", JSON.stringify(done));
    assert.ok(done.imported >= 2, `imported ${done.imported}`);
    assert.equal(done.credentialHeld, false, "credential wiped after the import");

    // Running it again stores nothing new: every Message-ID is already there.
    const second = await start();
    await importer.tick();
    const again = await waitFor(async () => {
      const j = await read(second);
      return j.status === "done" || j.status === "failed" ? j : null;
    }, 60_000, "second import to finish");
    assert.equal(again.status, "done", JSON.stringify(again));
    assert.equal(again.imported, 0);
    assert.ok(again.skippedDuplicate >= done.imported);
    await importer.stop();
  });

  test("a revoked app password ends the session", async () => {
    const c = imap();
    await c.connect();
    await c.mailboxOpen("INBOX");
    const list = (await (await fetch(`${BASE}/api/gateway/app-passwords`, { headers: { origin: BASE, "x-mailvault": "1" } })).json()) as {
      passwords: Array<{ id: string }>;
    };
    for (const p of list.passwords) {
      await fetch(`${BASE}/api/gateway/app-passwords/${p.id}`, { method: "DELETE", headers: { origin: BASE, "x-mailvault": "1" } });
    }
    // imapflow resolves STATUS to false on a NO/BYE instead of rejecting.
    const st = await c.status("Sent", { messages: true }).catch(() => false);
    assert.ok(!st, "STATUS must fail once the app password is revoked");
    c.close();
    const again = imap();
    await assert.rejects(again.connect());
  });
});
