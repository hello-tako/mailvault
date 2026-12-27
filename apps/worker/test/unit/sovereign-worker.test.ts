import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Miniflare } from "miniflare";
import {
  BYOC_SOVEREIGN_WORKER_MJS,
  SOVEREIGN_WORKER_VERSION,
} from "../../src/saas/generated-sovereign-worker";

interface SovereignModule {
  email(message: unknown, env: Record<string, unknown>, ctx?: unknown): Promise<void>;
  fetch(request: Request, env: Record<string, unknown>, ctx?: unknown): Promise<Response>;
}

const ACCESS_KEY = "sk_sovereign_test_key_9f8e7d6c5b4a3210";
const AUTH_HEADERS = { Authorization: `Bearer ${ACCESS_KEY}` };

let bundleCounter = 0;
async function loadBundle(): Promise<SovereignModule> {
  bundleCounter += 1;
  const source = `/* bundle-instance-${bundleCounter} */\n${BYOC_SOVEREIGN_WORKER_MJS}`;
  const url = `data:text/javascript;base64,${Buffer.from(source, "utf8").toString("base64")}`;
  const mod = (await import(/* @vite-ignore */ url)) as { default: SovereignModule };
  return mod.default;
}

function makeRawEmailMessage(opts: {
  from: string;
  to: string;
  raw: string | Uint8Array;
}): {
  message: {
    from: string;
    to: string;
    headers: Headers;
    raw: ReadableStream<Uint8Array>;
    rawSize: number;
    setReject: (reason: string) => void;
  };
  rejected: string[];
} {
  const bytes = typeof opts.raw === "string" ? new TextEncoder().encode(opts.raw) : opts.raw;
  const rejected: string[] = [];
  const raw = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return {
    message: {
      from: opts.from,
      to: opts.to,
      headers: new Headers({ from: opts.from, to: opts.to }),
      raw,
      rawSize: bytes.byteLength,
      setReject(reason: string) {
        rejected.push(reason);
      },
    },
    rejected,
  };
}

function wrapDbSpy(db: D1Database): { db: D1Database; queries: string[]; clear: () => void } {
  const queries: string[] = [];
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => {
          queries.push(sql);
          return target.prepare(sql);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  return { db: proxy, queries, clear: () => void queries.splice(0, queries.length) };
}

function req(path: string, init?: RequestInit, origin = "https://mail.customer.example"): Request {
  return new Request(`${origin}${path}`, init);
}

describe("Standalone Sovereign Worker v3 (generated bundle)", () => {
  let mf: Miniflare;
  let db: D1Database;
  let bucket: R2Bucket;
  let worker: SovereignModule;

  beforeAll(async () => {
    mf = new Miniflare({
      script: `export default { fetch() { return new Response("ok"); } }`,
      modules: true,
      compatibilityDate: "2024-12-30",
      d1Databases: { DB: "sovereign-test-db" },
      r2Buckets: { MAIL_BUCKET: "sovereign-test-bucket" },
    });
    db = (await mf.getD1Database("DB")) as unknown as D1Database;
    bucket = (await mf.getR2Bucket("MAIL_BUCKET")) as unknown as R2Bucket;
    worker = await loadBundle();
  });

  afterAll(async () => {
    await mf.dispose();
  });

  beforeEach(async () => {
    // Keep tables intact once created so schema cache stays accurate, clearing all rows & R2 objects.
    const tables = await db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name LIKE 'byoc_%'")
      .all<{ name: string; sql: string | null }>();
    // FTS5 (v4 search index) owns shadow tables like byoc_messages_fts_data that SQLite
    // refuses to modify directly; clearing the virtual table itself clears them.
    const virtualTables = (tables.results ?? [])
      .filter((t) => /^CREATE VIRTUAL TABLE/i.test(t.sql ?? ""))
      .map((t) => t.name);
    for (const t of tables.results ?? []) {
      if (t.name === "byoc_meta") continue;
      if (virtualTables.some((vt) => t.name.startsWith(`${vt}_`))) continue;
      await db.prepare(`DELETE FROM ${t.name}`).run();
    }
    const listed = await bucket.list();
    if (listed.objects.length > 0) {
      await bucket.delete(listed.objects.map((o) => o.key));
    }
  });

  function makeEnv(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      DB: db,
      MAIL_BUCKET: bucket,
      OWNER_ACCESS_KEY: ACCESS_KEY,
      ...overrides,
    };
  }

  it("emits a self-contained single-module ESM bundle passing publishFleetRelease checks", () => {
    expect(SOVEREIGN_WORKER_VERSION).toBe("4.0.0-sovereign");
    expect(BYOC_SOVEREIGN_WORKER_MJS.length).toBeGreaterThan(5_000);
    expect(BYOC_SOVEREIGN_WORKER_MJS).toMatch(/OWNER_ACCESS_KEY/);
    expect(BYOC_SOVEREIGN_WORKER_MJS).toMatch(/\basync\s+fetch\s*\(|\bfetch\s*:\s*async\s*\(|\bfetch\s*\(/);
    expect(BYOC_SOVEREIGN_WORKER_MJS).toMatch(/\basync\s+email\s*\(|\bemail\s*:\s*async\s*\(|\bemail\s*\(/);
    expect(BYOC_SOVEREIGN_WORKER_MJS).not.toMatch(/(?:^|[;\n])\s*(?:import|export)\s+[^;\n"']*\bfrom\s*["']/m);
    expect(BYOC_SOVEREIGN_WORKER_MJS).not.toMatch(/(?:^|[;\n])\s*import\s*["']/m);
  });

  it("serves public fast routes without running schema queries and returns 404 on unknown paths", async () => {
    const freshWorker = await loadBundle();
    const spy = wrapDbSpy(db);
    const env = makeEnv({ DB: spy.db, AI: { run: vi.fn() }, EMAIL: { send: vi.fn() } });

    const health = await freshWorker.fetch(req("/api/health"), env);
    expect(health.status).toBe(200);
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("strict-transport-security")).toContain("max-age=31536000");
    const healthJson = (await health.json()) as Record<string, unknown>;
    expect(healthJson).toEqual({
      ok: true,
      service: "mailvault-sovereign",
      version: "4.0.0-sovereign",
      d1: true,
      r2: true,
      ai: true,
      email: true,
    });
    expect(JSON.stringify(healthJson)).not.toContain(ACCESS_KEY);

    const sts = await freshWorker.fetch(req("/.well-known/mta-sts.txt"), env);
    expect(sts.status).toBe(200);
    expect(await sts.text()).toContain("version: STSv1");

    const robots = await freshWorker.fetch(req("/robots.txt"), env);
    expect(robots.status).toBe(200);
    expect(await robots.text()).toContain("Disallow: /");

    const fav = await freshWorker.fetch(req("/favicon.ico"), env);
    expect(fav.status).toBe(204);

    const unknownPage = await freshWorker.fetch(req("/does-not-exist", { headers: AUTH_HEADERS }), env);
    expect(unknownPage.status).toBe(404);

    const unknownApi = await freshWorker.fetch(req("/api/nope", { headers: AUTH_HEADERS }), env);
    expect(unknownApi.status).toBe(404);

    expect(spy.queries).toHaveLength(0);
  });

  it("enforces fail-closed auth, rejects ?key=, survives malformed cookies, and manages login/logout cookies", async () => {
    const env = makeEnv();

    // Fails closed when OWNER_ACCESS_KEY unset or whitespace
    expect((await worker.fetch(req("/api/messages", { headers: AUTH_HEADERS }), makeEnv({ OWNER_ACCESS_KEY: undefined }))).status).toBe(401);
    expect((await worker.fetch(req("/api/messages", { headers: AUTH_HEADERS }), makeEnv({ OWNER_ACCESS_KEY: "   " }))).status).toBe(401);

    // Query string ?key= is strictly rejected
    const qRes = await worker.fetch(req(`/api/messages?key=${encodeURIComponent(ACCESS_KEY)}`), env);
    expect(qRes.status).toBe(401);

    // Malformed percent-encoded cookie never throws 500
    const badCookieRes = await worker.fetch(req("/api/messages", { headers: { Cookie: "mv_node_key=%E0%A4%A; other=%ZZ" } }), env);
    expect(badCookieRes.status).toBe(401);

    // Unauthenticated GET / returns 401 login page without GET form
    const loginPage = await worker.fetch(req("/"), env);
    expect(loginPage.status).toBe(401);
    const loginHtml = await loginPage.text();
    expect(loginHtml).not.toMatch(/method\s*=\s*["']?get["']?/i);
    expect(loginHtml).toContain("/api/auth/login");
    expect(loginHtml).not.toContain(ACCESS_KEY);
    for (const m of loginHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      expect(() => new Function(m[1] ?? "")).not.toThrow();
    }

    // Wrong key returns 401
    const badLogin = await worker.fetch(
      req("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "wrong-key" }),
      }),
      env,
    );
    expect(badLogin.status).toBe(401);

    // Correct key sets HttpOnly; SameSite=Lax; Secure cookie
    const goodLogin = await worker.fetch(
      req("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: ACCESS_KEY }),
      }),
      env,
    );
    expect(goodLogin.status).toBe(200);
    const setCookie = goodLogin.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("mv_node_key=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Secure");

    const cookiePair = setCookie.split(";")[0] ?? "";
    expect((await worker.fetch(req("/api/messages", { headers: { Cookie: cookiePair } }), env)).status).toBe(200);

    // Authenticated GET / serves SPA HTML with valid JS, sandboxed iframe, and no meta refresh
    const appRes = await worker.fetch(req("/", { headers: { Cookie: cookiePair } }), env);
    expect(appRes.status).toBe(200);
    const appHtml = await appRes.text();
    expect(appHtml).not.toMatch(/http-equiv\s*=\s*["']?refresh["']?/i);
    expect(appHtml).toContain("allow-popups allow-popups-to-escape-sandbox");
    expect(appHtml).not.toContain(ACCESS_KEY);
    const scripts = [...appHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");
    expect(scripts.length).toBeGreaterThan(0);
    for (const s of scripts) {
      expect(() => new Function(s)).not.toThrow();
    }

    // Logout clears cookie
    const logoutRes = await worker.fetch(req("/api/auth/logout", { method: "POST" }), env);
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");

    // Bearer header and x-mailvault-key work
    expect((await worker.fetch(req("/api/messages", { headers: AUTH_HEADERS }), env)).status).toBe(200);
    expect((await worker.fetch(req("/api/messages", { headers: { "x-mailvault-key": ACCESS_KEY } }), env)).status).toBe(200);
  });

  it("parses folded headers, Vietnamese RFC 2047 adjacent words, ISO-8859-1, >300 KiB bodies, and safe attachments", async () => {
    const env = makeEnv();

    // 1. Folded Subject + Vietnamese RFC 2047 adjacent encoded-words + folded Content-Type + attachments
    const boundary = "mv-bound-001";
    const part1 = Buffer.from("Xin chào ", "utf8").toString("base64");
    const part2 = Buffer.from("thế giới Việt Nam", "utf8").toString("base64");
    const raw1 = [
      `From: =?UTF-8?B?${Buffer.from("Nguyễn Văn A", "utf8").toString("base64")}?= <alice@sender.example>`,
      `To: owner@customer.example`,
      `Message-ID: <msg-vn-1@sender.example>`,
      `Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass`,
      `Subject: =?UTF-8?B?${part1}?=\r\n =?UTF-8?B?${part2}?=\r\n\t(folded)`,
      `MIME-Version: 1.0`,
      `Content-Type: multipart/mixed;\r\n\tboundary="${boundary}"`,
      ``,
      `--${boundary}`,
      `Content-Type: multipart/alternative; boundary="alt-001"`,
      ``,
      `--alt-001`,
      `Content-Type: text/plain; charset=utf-8`,
      ``,
      `Real plain body: Tiếng Việt có dấu.`,
      `--alt-001`,
      `Content-Type: text/html; charset=utf-8`,
      ``,
      `<p>Real <b>HTML</b> body</p><script>alert(1)</script>`,
      `--alt-001--`,
      `--${boundary}`,
      `Content-Type: text/plain; charset=utf-8; name="note.txt"`,
      `Content-Disposition: attachment; filename="note.txt"`,
      ``,
      `ATTACHMENT TXT SHOULD NOT OVERWRITE BODY`,
      `--${boundary}`,
      `Content-Type: text/html; charset=utf-8; name="report.html"`,
      `Content-Disposition: attachment; filename="report.html"`,
      ``,
      `<html><body><script>evil()</script>ATTACHMENT HTML</body></html>`,
      `--${boundary}--`,
    ].join("\r\n");

    await worker.email(makeRawEmailMessage({ from: "alice@sender.example", to: "owner@customer.example", raw: raw1 }).message, env);

    // 2. ISO-8859-1 body
    const isoHeader =
      "From: cafe@paris.example\r\nTo: owner@customer.example\r\nMessage-ID: <msg-iso-1@paris.example>\r\n" +
      "Authentication-Results: mx.cloudflare.net; dmarc=fail\r\n" +
      "Subject: ISO test\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=iso-8859-1\r\n\r\n";
    const isoBody = Buffer.from("Caf\xe9 cr\xe8me et na\xefve", "latin1");
    await worker.email(
      makeRawEmailMessage({
        from: "cafe@paris.example",
        to: "owner@customer.example",
        raw: Buffer.concat([Buffer.from(isoHeader, "ascii"), isoBody]),
      }).message,
      env,
    );

    // 3. Large email > 300 KiB
    const filler = "A".repeat(310 * 1024);
    const tailMarker = "TAIL_MARKER_AFTER_310_KIB_INTACT";
    const largeRaw = [
      "From: big@sender.example",
      "To: owner@customer.example",
      "Message-ID: <msg-big-1@sender.example>",
      "Subject: Large Payload",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "",
      `${filler}\n${tailMarker}`,
    ].join("\r\n");
    await worker.email(makeRawEmailMessage({ from: "big@sender.example", to: "owner@customer.example", raw: largeRaw }).message, env);

    const listRes = await worker.fetch(req("/api/messages?folder=inbox", { headers: AUTH_HEADERS }), env);
    const listJson = (await listRes.json()) as { items: Array<Record<string, unknown>> };
    expect(listJson.items).toHaveLength(3);

    const vnSummary = listJson.items.find((i) => i.sender === "alice@sender.example")!;
    expect(vnSummary.senderName).toBe("Nguyễn Văn A");
    expect(vnSummary.subject).toBe("Xin chào thế giới Việt Nam (folded)");
    expect(vnSummary.authVerdict).toBe("PASS");
    expect(vnSummary.hasAttachments).toBe(true);

    const vnDetail = (await (
      await worker.fetch(req(`/api/messages/${vnSummary.id}`, { headers: AUTH_HEADERS }), env)
    ).json()) as {
      textBody: string;
      htmlBody: string;
      attachments: Array<{ id: string; filename: string; contentType: string; size: number }>;
    };
    expect(vnDetail.textBody).toContain("Tiếng Việt có dấu");
    expect(vnDetail.textBody).not.toContain("ATTACHMENT TXT");
    expect(vnDetail.htmlBody).toContain("Real <b>HTML</b> body");
    expect(vnDetail.htmlBody).not.toContain("<script>");
    expect(vnDetail.htmlBody).not.toContain("ATTACHMENT HTML");
    expect(vnDetail.attachments.map((a) => a.filename).sort()).toEqual(["note.txt", "report.html"]);

    // Download HTML attachment with strict security headers
    const htmlAtt = vnDetail.attachments.find((a) => a.filename === "report.html")!;
    const attRes = await worker.fetch(
      req(`/api/messages/${vnSummary.id}/attachments/${htmlAtt.id}`, { headers: AUTH_HEADERS }),
      env,
    );
    expect(attRes.status).toBe(200);
    expect(attRes.headers.get("content-disposition")).toContain("attachment;");
    expect(attRes.headers.get("content-disposition")).toContain('filename="report.html"');
    expect(attRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(attRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(await attRes.text()).toContain("ATTACHMENT HTML");

    // Download raw .eml
    const rawRes = await worker.fetch(req(`/api/messages/${vnSummary.id}/raw`, { headers: AUTH_HEADERS }), env);
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get("content-type")).toBe("message/rfc822");
    expect(rawRes.headers.get("content-disposition")).toContain("attachment;");
    expect(rawRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(rawRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");

    // ISO-8859-1 check
    const isoSummary = listJson.items.find((i) => i.sender === "cafe@paris.example")!;
    expect(isoSummary.authVerdict).toBe("FAIL");
    const isoDetail = (await (
      await worker.fetch(req(`/api/messages/${isoSummary.id}`, { headers: AUTH_HEADERS }), env)
    ).json()) as { textBody: string };
    expect(isoDetail.textBody).toContain("Café crème et naïve");

    // Large email check
    const bigSummary = listJson.items.find((i) => i.sender === "big@sender.example")!;
    const bigDetail = (await (
      await worker.fetch(req(`/api/messages/${bigSummary.id}`, { headers: AUTH_HEADERS }), env)
    ).json()) as { textBody: string };
    expect(bigDetail.textBody.length).toBeGreaterThan(310 * 1024);
    expect(bigDetail.textBody).toContain(tailMarker);
  });

  it("extracts OTP codes accurately while ignoring years, dates, and distant numbers", async () => {
    const env = makeEnv();
    const cases = [
      {
        id: "otp-valid",
        subj: "Your verification code",
        body: "Hello, your verification code is 482910. Valid for 10 minutes. Copyright 2026.",
        expected: "482910",
      },
      {
        id: "otp-vi",
        subj: "Bảo mật tài khoản",
        body: "Mã xác minh của bạn là 739104. Không chia sẻ với ai.",
        expected: "739104",
      },
      {
        id: "otp-year-date",
        subj: "Security notice",
        body: "Your login was recorded on 2026-12-17 and verified on 12/17/2026. Copyright 2026.",
        expected: null,
      },
      {
        id: "otp-far",
        subj: "Security summary",
        body: `Login succeeded. ${"This is routine status padding text. ".repeat(10)} Reference number: 998877.`,
        expected: null,
      },
    ];

    for (const c of cases) {
      const raw = `From: auth@service.example\r\nTo: owner@customer.example\r\nMessage-ID: <${c.id}@service.example>\r\nSubject: =?UTF-8?B?${Buffer.from(c.subj).toString("base64")}?=\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${c.body}`;
      await worker.email(makeRawEmailMessage({ from: "auth@service.example", to: "owner@customer.example", raw }).message, env);
    }

    const listJson = (await (
      await worker.fetch(req("/api/messages?folder=inbox", { headers: AUTH_HEADERS }), env)
    ).json()) as { items: Array<{ messageIdHeader: string; otpCode: string | null }> };

    for (const c of cases) {
      const found = listJson.items.find((i) => i.messageIdHeader === `${c.id}@service.example`);
      expect(found?.otpCode).toBe(c.expected);
    }
  });

  it("deduplicates identical Message-ID deliveries and rejects disabled/paused aliases and unconfigured storage", async () => {
    const env = makeEnv();

    // Unconfigured storage rejects & throws
    const noStore = makeRawEmailMessage({
      from: "a@b.example",
      to: "owner@customer.example",
      raw: "Subject: Hi\r\n\r\nTest",
    });
    await expect(worker.email(noStore.message, { OWNER_ACCESS_KEY: ACCESS_KEY })).rejects.toThrow(/storage/i);
    expect(noStore.rejected).toHaveLength(1);

    // Duplicate Message-ID stored only once
    const dupRaw = "From: a@b.example\r\nTo: owner@customer.example\r\nMessage-ID: <dup-1@b.example>\r\nSubject: Dup\r\n\r\nHello";
    await worker.email(makeRawEmailMessage({ from: "a@b.example", to: "owner@customer.example", raw: dupRaw }).message, env);
    await worker.email(makeRawEmailMessage({ from: "a@b.example", to: "owner@customer.example", raw: dupRaw }).message, env);

    const countRow = await db.prepare("SELECT COUNT(*) AS cnt FROM byoc_messages").first<{ cnt: number }>();
    expect(countRow?.cnt).toBe(1);
    const r2Objects = await bucket.list();
    expect(r2Objects.objects).toHaveLength(1);

    // Disabled & paused aliases reject inbound mail
    await worker.fetch(
      req("/api/aliases", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "content-type": "application/json" },
        body: JSON.stringify({ address: "blocked@customer.example", status: "DISABLED" }),
      }),
      env,
    );
    await worker.fetch(
      req("/api/aliases", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "content-type": "application/json" },
        body: JSON.stringify({ address: "paused@customer.example", status: "PAUSED" }),
      }),
      env,
    );

    const rej1 = makeRawEmailMessage({ from: "x@y.example", to: "BLOCKED@customer.example", raw: "Subject: Blocked\r\n\r\nNope" });
    await worker.email(rej1.message, env);
    expect(rej1.rejected).toHaveLength(1);

    const rej2 = makeRawEmailMessage({ from: "x@y.example", to: "paused@customer.example", raw: "Subject: Paused\r\n\r\nNope" });
    await worker.email(rej2.message, env);
    expect(rej2.rejected).toHaveLength(1);

    const afterCount = await db.prepare("SELECT COUNT(*) AS cnt FROM byoc_messages").first<{ cnt: number }>();
    expect(afterCount?.cnt).toBe(1);
  });

  it("caches schema readiness across requests and migrates legacy v1 databases without failing ALTERs", async () => {
    const isolatedMf = new Miniflare({
      script: `export default { fetch() { return new Response("ok"); } }`,
      modules: true,
      compatibilityDate: "2024-12-30",
      d1Databases: { DB: "sovereign-legacy-db" },
    });
    try {
      const legacyDb = (await isolatedMf.getD1Database("DB")) as unknown as D1Database;
      // Legacy v3.0.0 schema (no byoc_meta, missing v2 columns)
      await legacyDb
        .prepare(
          `CREATE TABLE byoc_messages (
            id TEXT PRIMARY KEY,
            sender TEXT NOT NULL,
            sender_name TEXT,
            recipient TEXT NOT NULL,
            subject TEXT NOT NULL,
            preview TEXT NOT NULL,
            text_body TEXT,
            html_body TEXT,
            otp_code TEXT,
            raw_key TEXT NOT NULL DEFAULT '',
            is_read INTEGER NOT NULL DEFAULT 0,
            starred INTEGER NOT NULL DEFAULT 0,
            archived INTEGER NOT NULL DEFAULT 0,
            trashed INTEGER NOT NULL DEFAULT 0,
            received_at TEXT NOT NULL
          )`,
        )
        .run();

      const freshWorker = await loadBundle();
      const spy = wrapDbSpy(legacyDb);
      const env = { DB: spy.db, OWNER_ACCESS_KEY: ACCESS_KEY };

      const first = await freshWorker.fetch(req("/api/messages", { headers: AUTH_HEADERS }), env);
      expect(first.status).toBe(200);
      const ddlFirst = spy.queries.filter((q) => /^\s*(CREATE|ALTER)\s+TABLE/i.test(q));
      expect(ddlFirst.length).toBeGreaterThan(0);

      // Verify only missing columns were altered (sender_name already existed)
      expect(ddlFirst.some((q) => /ADD COLUMN\s+sender_name/i.test(q))).toBe(false);
      expect(ddlFirst.some((q) => /ADD COLUMN\s+dedupe_key/i.test(q))).toBe(true);
      expect(ddlFirst.some((q) => /ADD COLUMN\s+is_spam/i.test(q))).toBe(true);

      // Second request executes ZERO CREATE/ALTER TABLE queries
      spy.clear();
      const second = await freshWorker.fetch(req("/api/messages", { headers: AUTH_HEADERS }), env);
      expect(second.status).toBe(200);
      const ddlSecond = spy.queries.filter((q) => /^\s*(CREATE|ALTER)\s+TABLE/i.test(q));
      expect(ddlSecond).toHaveLength(0);
      expect(spy.queries.some((q) => /byoc_meta/i.test(q))).toBe(false);
    } finally {
      await isolatedMf.dispose();
    }
  });

  it("supports POST /api/send with thread_key matching and POST /api/ai/summarize", async () => {
    const sentPayloads: unknown[] = [];
    const env = makeEnv({
      EMAIL: {
        send: async (payload: unknown) => {
          sentPayloads.push(payload);
          return { messageId: "<out-1@customer.example>" };
        },
      },
      AI: {
        run: async () => ({
          response: JSON.stringify({
            summary: "Project kickoff confirmed.",
            keyPoints: ["Starts Monday"],
            actionItems: ["Send agenda"],
          }),
        }),
      },
    });

    // Returns 503 when EMAIL or AI unbound
    const noEmailRes = await worker.fetch(
      req("/api/send", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "content-type": "application/json" },
        body: JSON.stringify({ from: "me@customer.example", to: "bob@example.com", subject: "Hi", text: "Hello" }),
      }),
      makeEnv({ EMAIL: undefined }),
    );
    expect(noEmailRes.status).toBe(503);

    const noAiRes = await worker.fetch(
      req("/api/ai/summarize", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "content-type": "application/json" },
        body: JSON.stringify({ messageId: "any" }),
      }),
      makeEnv({ AI: undefined }),
    );
    expect(noAiRes.status).toBe(503);

    // Deliver root message + reply in same thread
    await worker.email(
      makeRawEmailMessage({
        from: "bob@example.com",
        to: "me@customer.example",
        raw: "From: bob@example.com\r\nTo: me@customer.example\r\nMessage-ID: <root-1@example.com>\r\nSubject: Kickoff\r\n\r\nStarts Monday.",
      }).message,
      env,
    );
    await worker.email(
      makeRawEmailMessage({
        from: "bob@example.com",
        to: "me@customer.example",
        raw: "From: bob@example.com\r\nTo: me@customer.example\r\nMessage-ID: <reply-2@example.com>\r\nIn-Reply-To: <root-1@example.com>\r\nReferences: <root-1@example.com>\r\nSubject: Re: Kickoff\r\n\r\nPlease send agenda.",
      }).message,
      env,
    );

    // Reply to reply-2 (without passing References) should resolve root thread_key
    const sendRes = await worker.fetch(
      req("/api/send", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "content-type": "application/json" },
        body: JSON.stringify({
          from: "me@customer.example",
          fromName: "Me",
          to: "bob@example.com",
          subject: "Re: Kickoff",
          text: "Agenda attached soon.",
          inReplyTo: "<reply-2@example.com>",
        }),
      }),
      env,
    );
    expect(sendRes.status).toBe(201);
    const sendJson = (await sendRes.json()) as { id: string; messageId: string; sent: boolean; threadKey: string };
    expect(sendJson.sent).toBe(true);
    expect(sendJson.messageId).toBe("<out-1@customer.example>");
    expect(sendJson.threadKey).toBe("root-1@example.com");
    expect(sentPayloads).toHaveLength(1);

    const sentList = (await (
      await worker.fetch(req("/api/messages?folder=sent", { headers: AUTH_HEADERS }), env)
    ).json()) as { items: Array<{ id: string; direction: string; threadKey: string }> };
    expect(sentList.items).toHaveLength(1);
    expect(sentList.items[0]?.direction).toBe("OUT");
    expect(sentList.items[0]?.threadKey).toBe("root-1@example.com");

    // AI summarize
    const aiRes = await worker.fetch(
      req("/api/ai/summarize", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "content-type": "application/json" },
        body: JSON.stringify({ messageId: sendJson.id, lang: "en" }),
      }),
      env,
    );
    expect(aiRes.status).toBe(200);
    expect(await aiRes.json()).toEqual({
      summary: "Project kickoff confirmed.",
      keyPoints: ["Starts Monday"],
      actionItems: ["Send agenda"],
    });
  });

  it("handles pagination, folder filters, escaped LIKE search, PATCH, DELETE (with R2 cleanup), bulk, empty-trash, and aliases CRUD", async () => {
    const env = makeEnv();

    // Ensure schema exists first
    await worker.fetch(req("/api/messages", { headers: AUTH_HEADERS }), env);

    const seed = [
      { id: "m1", subj: "Save 50% today", body: "Discount inside", at: "2026-12-01T10:00:00.000Z" },
      { id: "m2", subj: "Save 500 today", body: "Not a percent sign", at: "2026-12-02T10:00:00.000Z" },
      { id: "m3", subj: "snake_case_token", body: "Hidden body keyword: zephyr_99", at: "2026-12-03T10:00:00.000Z" },
      { id: "m4", subj: "snakeXcaseXtoken", body: "Plain body", at: "2026-12-04T10:00:00.000Z" },
      { id: "m5", subj: "Trash me", body: "Old mail", at: "2026-12-05T10:00:00.000Z" },
    ];
    for (const s of seed) {
      const rawKey = `raw/${s.id}.eml`;
      await bucket.put(rawKey, `raw-${s.id}`);
      await db
        .prepare(
          `INSERT INTO byoc_messages (
             id, direction, thread_key, sender, recipient, subject, preview, text_body,
             raw_key, is_read, starred, archived, trashed, is_spam, received_at
           ) VALUES (?1, 'IN', ?1, 'a@b.example', 'me@c.example', ?2, ?3, ?4, ?5, 0, 0, 0, 0, 0, ?6)`,
        )
        .bind(s.id, s.subj, s.subj, s.body, rawKey, s.at)
        .run();
      // v4: ingest/send keep the FTS5 search index in step with byoc_messages; mirror that for seeded rows.
      await db
        .prepare(
          `INSERT INTO byoc_messages_fts (message_id, subject, preview, sender, recipient, text_body)
           VALUES (?1, ?2, ?3, 'a@b.example', 'me@c.example', ?4)`,
        )
        .bind(s.id, s.subj, s.subj, s.body)
        .run();
    }

    // Cursor pagination (limit=2)
    const p1 = (await (await worker.fetch(req("/api/messages?limit=2", { headers: AUTH_HEADERS }), env)).json()) as {
      items: Array<{ id: string }>;
      nextCursor: string | null;
      counts: Record<string, number>;
    };
    expect(p1.items.map((i) => i.id)).toEqual(["m5", "m4"]);
    expect(p1.nextCursor).toBeTruthy();
    expect(p1.counts.inbox).toBe(5);

    const p2 = (await (
      await worker.fetch(req(`/api/messages?limit=2&cursor=${encodeURIComponent(p1.nextCursor!)}`, { headers: AUTH_HEADERS }), env)
    ).json()) as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(p2.items.map((i) => i.id)).toEqual(["m3", "m2"]);
    expect(p2.nextCursor).toBeTruthy();

    // Escaped LIKE search for '%' and '_' and text_body
    const pct = (await (await worker.fetch(req("/api/messages?q=50%25", { headers: AUTH_HEADERS }), env)).json()) as {
      items: Array<{ id: string }>;
    };
    expect(pct.items.map((i) => i.id)).toEqual(["m1"]);

    const und = (await (await worker.fetch(req("/api/messages?q=snake_case", { headers: AUTH_HEADERS }), env)).json()) as {
      items: Array<{ id: string }>;
    };
    expect(und.items.map((i) => i.id)).toEqual(["m3"]);

    const bodySearch = (await (await worker.fetch(req("/api/messages?q=zephyr_99", { headers: AUTH_HEADERS }), env)).json()) as {
      items: Array<{ id: string }>;
    };
    expect(bodySearch.items.map((i) => i.id)).toEqual(["m3"]);

    // PATCH + folder filters
    await worker.fetch(
      req("/api/messages/m1", {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "content-type": "application/json" },
        body: JSON.stringify({ starred: true, archived: true }),
      }),
      env,
    );
    await worker.fetch(
      req("/api/messages/m2", {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "content-type": "application/json" },
        body: JSON.stringify({ isSpam: true }),
      }),
      env,
    );
    await worker.fetch(
      req("/api/messages/bulk", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "content-type": "application/json" },
        body: JSON.stringify({ ids: ["m5"], action: "trash" }),
      }),
      env,
    );

    const starred = (await (await worker.fetch(req("/api/messages?folder=starred", { headers: AUTH_HEADERS }), env)).json()) as { items: Array<{ id: string }> };
    const archived = (await (await worker.fetch(req("/api/messages?folder=archived", { headers: AUTH_HEADERS }), env)).json()) as { items: Array<{ id: string }> };
    const spam = (await (await worker.fetch(req("/api/messages?folder=spam", { headers: AUTH_HEADERS }), env)).json()) as { items: Array<{ id: string }> };
    const trash = (await (await worker.fetch(req("/api/messages?folder=trash", { headers: AUTH_HEADERS }), env)).json()) as { items: Array<{ id: string }> };
    expect(starred.items.map((i) => i.id)).toEqual(["m1"]);
    expect(archived.items.map((i) => i.id)).toEqual(["m1"]);
    expect(spam.items.map((i) => i.id)).toEqual(["m2"]);
    expect(trash.items.map((i) => i.id)).toEqual(["m5"]);

    // DELETE cleans R2 & returns 404 on missing
    expect(await bucket.get("raw/m4.eml")).not.toBeNull();
    const delOk = await worker.fetch(req("/api/messages/m4", { method: "DELETE", headers: AUTH_HEADERS }), env);
    expect(delOk.status).toBe(200);
    expect(await bucket.get("raw/m4.eml")).toBeNull();
    const delMissing = await worker.fetch(req("/api/messages/m4", { method: "DELETE", headers: AUTH_HEADERS }), env);
    expect(delMissing.status).toBe(404);

    // Empty trash cleans R2
    expect(await bucket.get("raw/m5.eml")).not.toBeNull();
    const emptyRes = await worker.fetch(req("/api/messages/empty-trash", { method: "POST", headers: AUTH_HEADERS }), env);
    expect(emptyRes.status).toBe(200);
    expect((await emptyRes.json()) as { deleted: number }).toMatchObject({ deleted: 1 });
    expect(await bucket.get("raw/m5.eml")).toBeNull();

    // Aliases CRUD
    const createAlias = await worker.fetch(
      req("/api/aliases", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "content-type": "application/json" },
        body: JSON.stringify({ address: "Support@Customer.Example", label: "Helpdesk" }),
      }),
      env,
    );
    expect(createAlias.status).toBe(201);
    expect(await createAlias.json()).toMatchObject({
      address: "support@customer.example",
      label: "Helpdesk",
      status: "ACTIVE",
    });

    const patchAlias = await worker.fetch(
      req(`/api/aliases/${encodeURIComponent("support@customer.example")}`, {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "content-type": "application/json" },
        body: JSON.stringify({ status: "PAUSED", label: "On hold" }),
      }),
      env,
    );
    expect(patchAlias.status).toBe(200);
    expect(await patchAlias.json()).toMatchObject({ status: "PAUSED", label: "On hold" });

    const listAlias = (await (await worker.fetch(req("/api/aliases", { headers: AUTH_HEADERS }), env)).json()) as {
      items: Array<{ address: string }>;
    };
    expect(listAlias.items.map((a) => a.address)).toContain("support@customer.example");

    const delAlias = await worker.fetch(
      req(`/api/aliases/${encodeURIComponent("support@customer.example")}`, {
        method: "DELETE",
        headers: AUTH_HEADERS,
      }),
      env,
    );
    expect(delAlias.status).toBe(200);
    const delAliasMissing = await worker.fetch(
      req(`/api/aliases/${encodeURIComponent("support@customer.example")}`, {
        method: "DELETE",
        headers: AUTH_HEADERS,
      }),
      env,
    );
    expect(delAliasMissing.status).toBe(404);
  });

  it("cleans up orphaned R2 objects on D1 insert failure and handles markRead=0, attachment delete, bulk delete, and AI fallback", async () => {
    const env = makeEnv({
      AI: { run: async () => ({ response: "Plain fallback summary." }) },
    });

    // Ensure schema is initialized before injecting D1 batch failure
    await worker.fetch(req("/api/messages", { headers: AUTH_HEADERS }), env);

    const failingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async () => {
            throw new Error("Simulated D1 write failure");
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const rawWithAtt = [
      "From: sender@example.com",
      "To: owner@customer.example",
      "Message-ID: <fail-r2-1@example.com>",
      "Subject: Fail Test",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b-fail"',
      "",
      "--b-fail",
      "Content-Type: text/plain",
      "",
      "Body text",
      "--b-fail",
      'Content-Type: text/plain; name="doc.txt"',
      'Content-Disposition: attachment; filename="doc.txt"',
      "",
      "Secret attachment",
      "--b-fail--",
    ].join("\r\n");

    await expect(
      worker.email(
        makeRawEmailMessage({ from: "sender@example.com", to: "owner@customer.example", raw: rawWithAtt }).message,
        makeEnv({ DB: failingDb }),
      ),
    ).rejects.toThrow("Simulated D1 write failure");
    expect((await bucket.list()).objects).toHaveLength(0);

    // Succeed against real DB, verify markRead=0 and default markRead
    await worker.email(
      makeRawEmailMessage({ from: "sender@example.com", to: "owner@customer.example", raw: rawWithAtt }).message,
      env,
    );
    const list = (await (await worker.fetch(req("/api/messages", { headers: AUTH_HEADERS }), env)).json()) as {
      items: Array<{ id: string }>;
    };
    const msgId = list.items[0]!.id;
    expect((await bucket.list()).objects).toHaveLength(2); // raw + attachment

    const peek = (await (
      await worker.fetch(req(`/api/messages/${msgId}?markRead=0`, { headers: AUTH_HEADERS }), env)
    ).json()) as { isRead: boolean; thread: Array<{ id: string }> };
    expect(peek.isRead).toBe(false);
    expect(peek.thread.map((t) => t.id)).toEqual([msgId]);

    const read = (await (
      await worker.fetch(req(`/api/messages/${msgId}`, { headers: AUTH_HEADERS }), env)
    ).json()) as { isRead: boolean };
    expect(read.isRead).toBe(true);

    // AI plain-text fallback
    const ai = (await (
      await worker.fetch(
        req("/api/ai/summarize", {
          method: "POST",
          headers: { ...AUTH_HEADERS, "content-type": "application/json" },
          body: JSON.stringify({ messageId: msgId }),
        }),
        env,
      )
    ).json()) as { summary: string; keyPoints: string[]; actionItems: string[] };
    expect(ai).toEqual({ summary: "Plain fallback summary.", keyPoints: [], actionItems: [] });

    // Bulk delete removes both raw and attachment R2 objects
    const bulkDel = await worker.fetch(
      req("/api/messages/bulk", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "content-type": "application/json" },
        body: JSON.stringify({ ids: [msgId], action: "delete" }),
      }),
      env,
    );
    expect(bulkDel.status).toBe(200);
    expect(await bulkDel.json()).toEqual({ ok: true, action: "delete", affected: 1 });
    expect((await bucket.list()).objects).toHaveLength(0);
  });
});
