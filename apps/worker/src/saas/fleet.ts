import type {
  FleetDeployInput,
  FleetNode,
  FleetRelease,
  FleetRolloutInput,
  PublishFleetReleaseInput,
} from "@mailvault/shared";
import type { Env } from "../env";
import { AppError, badRequest, notFound } from "../lib/errors";
import { log } from "../lib/logging";
import { newId, nowIso, sha256Hex } from "../lib/util";
import { decryptSecret } from "./crypto";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const DEFAULT_COMPAT_DATE = "2026-07-02";

/**
 * Self-contained Sovereign BYOC Data Plane Worker (v3.0.0-sovereign) shipped into customer
 * Cloudflare accounts. Parses multipart MIME, RFC 2047 UTF-8 headers, HTML/text bodies, and
 * OTP verification codes into the customer's own D1 (+ optional R2 when enabled), and serves
 * a clean Material light-mode standalone inbox protected by OWNER_ACCESS_KEY.
 */
export const BYOC_SOVEREIGN_WORKER_MJS = `const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));

function decodeB64Bytes(b64) {
  const clean = b64.replace(/\\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeQpBytes(input, isHeader) {
  const normalized = isHeader ? input.replace(/_/g, " ") : input.replace(/=\\r?\\n/g, "");
  const bytes = [];
  for (let i = 0; i < normalized.length; i++) {
    if (normalized[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(normalized.slice(i + 1, i + 3))) {
      bytes.push(parseInt(normalized.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(normalized.charCodeAt(i) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

function decodeCharset(bytes, charset) {
  try {
    return new TextDecoder((charset || "utf-8").trim().toLowerCase(), { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

function decodeRfc2047(raw) {
  if (!raw) return "";
  return raw.replace(/=\\?([^?\\s]+)\\?([bBqQ])\\?([^?]+)\\?=/g, (_, cs, enc, data) => {
    try {
      const bytes = enc.toUpperCase() === "B" ? decodeB64Bytes(data) : decodeQpBytes(data, true);
      return decodeCharset(bytes, cs);
    } catch {
      return data;
    }
  });
}

function headerVal(rawHeaders, name) {
  const re = new RegExp("^" + name + ":\\\\s*([^\\\\r\\\\n]+(?:\\\\r?\\\\n[ \\\\t]+[^\\\\r\\\\n]+)*)", "im");
  const m = re.exec(rawHeaders);
  return m ? decodeRfc2047(m[1].replace(/\\\\r?\\\\n[ \\\\t]+/g, " ").trim()) : "";
}

function parseFromDisplay(fromHeader, fallback) {
  const m = /^"?([^"<]+?)"?\\s*<([^>]+)>$/.exec((fromHeader || "").trim());
  if (m) return { name: m[1].trim(), addr: m[2].trim() };
  return { name: "", addr: (fallback || fromHeader || "unknown").trim() };
}

function decodeBody(body, encoding, charset) {
  const enc = (encoding || "").toLowerCase();
  try {
    if (enc.includes("base64")) return decodeCharset(decodeB64Bytes(body), charset);
    if (enc.includes("quoted-printable")) return decodeCharset(decodeQpBytes(body, false), charset);
  } catch {}
  return body;
}

function extractMimeBodies(rawText) {
  const splitIdx = rawText.search(/\\r?\\n\\r?\\n/);
  const headers = splitIdx >= 0 ? rawText.slice(0, splitIdx) : rawText;
  const body = splitIdx >= 0 ? rawText.slice(splitIdx).replace(/^\\r?\\n\\r?\\n/, "") : "";
  const ct = headerVal(headers, "Content-Type") || "text/plain; charset=utf-8";
  const cte = headerVal(headers, "Content-Transfer-Encoding");
  const charsetMatch = /charset="?([^";\\s]+)"?/i.exec(ct);
  const boundaryMatch = /boundary="?([^";\\r\\n]+)"?/i.exec(ct);

  let textBody = "";
  let htmlBody = "";

  if (boundaryMatch && /multipart\\//i.test(ct)) {
    const parts = body.split("--" + boundaryMatch[1]);
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i];
      if (!part || part.startsWith("--")) continue;
      const sub = extractMimeBodies(part.replace(/^\\r?\\n/, ""));
      if (!textBody && sub.textBody) textBody = sub.textBody;
      if (!htmlBody && sub.htmlBody) htmlBody = sub.htmlBody;
    }
  } else if (/text\\/html/i.test(ct)) {
    htmlBody = decodeBody(body, cte, charsetMatch?.[1]);
  } else if (/text\\/plain/i.test(ct)) {
    textBody = decodeBody(body, cte, charsetMatch?.[1]);
  }
  return { headers, textBody, htmlBody };
}

function extractOtp(subject, text) {
  const combined = (subject || "") + "\\n" + (text || "").slice(0, 1800);
  if (!/(otp|code|verify|verification|passcode|mã|xác\\s*minh|xác\\s*nhận|đăng\\s*nhập|login|security)/i.test(combined)) {
    return null;
  }
  const m = /\\b([0-9]{4,8})\\b/.exec(combined);
  return m ? m[1] : null;
}

function readCookie(req, name) {
  const h = req.headers.get("cookie") || "";
  for (const part of h.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return "";
}

function constantTimeEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function isAuthorized(req, env) {
  const expected = (env.OWNER_ACCESS_KEY || "").trim();
  // Fail closed when OWNER_ACCESS_KEY is unset so a misconfigured deploy never exposes mail.
  if (!expected) return false;
  const url = new URL(req.url);
  if (constantTimeEq(url.searchParams.get("key") || "", expected)) return true;
  const auth = req.headers.get("authorization") || "";
  if (auth.startsWith("Bearer ") && constantTimeEq(auth.slice(7), expected)) return true;
  return constantTimeEq(readCookie(req, "mv_node_key"), expected);
}

async function ensureSchema(db) {
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS byoc_messages (id TEXT PRIMARY KEY, sender TEXT NOT NULL, sender_name TEXT, recipient TEXT NOT NULL, subject TEXT NOT NULL, preview TEXT NOT NULL, text_body TEXT, html_body TEXT, otp_code TEXT, raw_key TEXT NOT NULL DEFAULT '', is_read INTEGER NOT NULL DEFAULT 0, starred INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, trashed INTEGER NOT NULL DEFAULT 0, received_at TEXT NOT NULL)"
  ).run();
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS byoc_aliases (address TEXT PRIMARY KEY, label TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE', created_at TEXT NOT NULL)"
  ).run();
  const alters = [
    "ALTER TABLE byoc_messages ADD COLUMN sender_name TEXT",
    "ALTER TABLE byoc_messages ADD COLUMN text_body TEXT",
    "ALTER TABLE byoc_messages ADD COLUMN html_body TEXT",
    "ALTER TABLE byoc_messages ADD COLUMN otp_code TEXT",
    "ALTER TABLE byoc_messages ADD COLUMN is_read INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE byoc_messages ADD COLUMN starred INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE byoc_messages ADD COLUMN archived INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE byoc_messages ADD COLUMN trashed INTEGER NOT NULL DEFAULT 0",
  ];
  for (const stmt of alters) {
    try { await db.prepare(stmt).run(); } catch {}
  }
}

export default {
  async email(message, env) {
    const id = crypto.randomUUID();
    const rawBuf = await new Response(message.raw).arrayBuffer();
    const rawText = new TextDecoder("utf-8", { fatal: false }).decode(rawBuf.slice(0, 262144));
    const parsed = extractMimeBodies(rawText);
    const subject = headerVal(parsed.headers, "Subject") || "(Không có tiêu đề)";
    const fromParsed = parseFromDisplay(headerVal(parsed.headers, "From"), message.from);
    const plainSource = parsed.textBody || parsed.htmlBody.replace(/<style[\\s\\S]*?<\\/style>/gi, " ").replace(/<[^>]+>/g, " ");
    const preview = plainSource.replace(/\\s+/g, " ").trim().slice(0, 240);
    const otpCode = extractOtp(subject, plainSource);
    const receivedAt = new Date().toISOString();
    const rawKey = env.MAIL_BUCKET ? ("raw/" + receivedAt.slice(0, 10) + "/" + id + ".eml") : "";

    if (env.MAIL_BUCKET && rawKey) {
      await env.MAIL_BUCKET.put(rawKey, rawBuf, { httpMetadata: { contentType: "message/rfc822" } });
    }
    if (env.DB) {
      await ensureSchema(env.DB);
      await env.DB.prepare(
        "INSERT INTO byoc_messages (id, sender, sender_name, recipient, subject, preview, text_body, html_body, otp_code, raw_key, is_read, starred, archived, trashed, received_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, 0, 0, 0, ?11)"
      ).bind(
        id,
        fromParsed.addr || message.from || "unknown",
        fromParsed.name || null,
        message.to || "unknown",
        subject,
        preview,
        parsed.textBody.slice(0, 65536) || null,
        parsed.htmlBody.slice(0, 131072) || null,
        otpCode,
        rawKey,
        receivedAt,
      ).run();
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      return Response.json({
        ok: true,
        service: "mailvault-byoc-node",
        version: env.MAILVAULT_BUNDLE_VERSION || "3.0.0-sovereign",
        d1: Boolean(env.DB),
        r2: Boolean(env.MAIL_BUCKET),
      });
    }

    const secHeaders = {
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    };
    if (url.pathname === "/api/auth/login" && request.method === "POST") {
      let keyInput = "";
      const ct = request.headers.get("content-type") || "";
      if (ct.includes("application/json")) {
        const body = await request.json().catch(() => null);
        keyInput = typeof body?.key === "string" ? body.key.trim() : "";
      } else {
        const fd = await request.formData().catch(() => null);
        keyInput = typeof fd?.get("key") === "string" ? String(fd.get("key")).trim() : "";
      }
      if (!env.OWNER_ACCESS_KEY || !keyInput || !constantTimeEq(keyInput, env.OWNER_ACCESS_KEY)) {
        return Response.json({ error: "Invalid access key" }, { status: 401, headers: secHeaders });
      }
      const headers = new Headers({
        ...secHeaders,
        Location: "/",
        "Set-Cookie": "mv_node_key=" + encodeURIComponent(keyInput) + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000",
      });
      return ct.includes("application/json")
        ? Response.json({ ok: true }, { status: 200, headers })
        : new Response(null, { status: 303, headers });
    }

    if (!isAuthorized(request, env)) {
      return new Response(
        '<!doctype html><html><body style="margin:0;background:#f6f8fc;color:#1f1f1f;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;display:grid;place-items:center;min-height:100vh;padding:16px"><form method="post" action="/api/auth/login" style="background:#ffffff;padding:32px;border-radius:16px;border:1px solid #dadce0;box-shadow:0 8px 24px rgba(15,23,42,.08);max-width:380px;width:100%"><h2 style="margin:0 0 8px;color:#1a73e8;font-size:20px">MailVault Sovereign Node</h2><p style="margin:0 0 18px;color:#5f6368;font-size:14px;line-height:1.5">Nhập mã khóa BYOC để mở hộp thư độc lập chạy trên Cloudflare của bạn.</p><input type="password" name="key" placeholder="Access key" autocomplete="current-password" required style="width:100%;height:44px;padding:0 12px;border-radius:8px;border:1px solid #dadce0;background:#fff;color:#1f1f1f;margin-bottom:14px;box-sizing:border-box;font-size:14px"><button type="submit" style="width:100%;height:44px;border-radius:999px;border:0;background:#1a73e8;color:#fff;font-weight:600;font-size:14px;cursor:pointer">Mở khóa Hộp thư</button></form></body></html>',
        { status: 401, headers: { "content-type": "text/html; charset=utf-8", ...secHeaders } }
      );
    }

    if (url.pathname === "/api/messages" && request.method === "GET") {
      if (!env.DB) return Response.json({ items: [] });
      await ensureSchema(env.DB);
      const { results } = await env.DB.prepare(
        "SELECT id, sender, sender_name, recipient, subject, preview, otp_code, raw_key, is_read, starred, archived, trashed, received_at FROM byoc_messages WHERE COALESCE(trashed, 0) = 0 ORDER BY received_at DESC LIMIT 80"
      ).all();
      return Response.json({ items: results || [] });
    }

    if (url.pathname.startsWith("/api/messages/") && url.pathname.endsWith("/raw")) {
      const id = url.pathname.split("/")[3] || "";
      if (!env.DB || !env.MAIL_BUCKET) return new Response("Raw storage unavailable", { status: 404 });
      const row = await env.DB.prepare("SELECT raw_key FROM byoc_messages WHERE id = ?1").bind(id).first();
      if (!row || !row.raw_key) return new Response("Not found", { status: 404 });
      const obj = await env.MAIL_BUCKET.get(row.raw_key);
      if (!obj) return new Response("Not found", { status: 404 });
      return new Response(obj.body, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    let items = [];
    if (env.DB) {
      await ensureSchema(env.DB);
      const res = await env.DB.prepare(
        "SELECT id, sender, sender_name, recipient, subject, preview, otp_code, raw_key, is_read, starred, received_at FROM byoc_messages WHERE COALESCE(trashed, 0) = 0 ORDER BY received_at DESC LIMIT 50"
      ).all();
      items = res.results || [];
    }

    const rowsHtml = items.length === 0
      ? '<div style="padding:56px 24px;text-align:center;color:#5f6368"><div style="font-size:16px;font-weight:600;color:#1f1f1f;margin-bottom:6px">Hộp thư Sovereign đã sẵn sàng</div><div>Gửi một email thử nghiệm đến tên miền của bạn để thấy thư xuất hiện tức thì tại đây.</div></div>'
      : items.map((m) => '<div style="padding:16px 22px;border-bottom:1px solid #eceff4;display:grid;gap:4px"><div style="display:flex;justify-content:space-between;gap:12px;font-size:12.5px;color:#5f6368"><span><strong style="color:#1f1f1f">' + esc(m.sender_name || m.sender) + '</strong> &rarr; ' + esc(m.recipient) + '</span><span>' + esc(m.received_at) + '</span></div><div style="font-size:15px;font-weight:600;color:#1f1f1f;display:flex;align-items:center;gap:8px;flex-wrap:wrap"><span>' + esc(m.subject) + '</span>' + (m.otp_code ? '<span style="background:#e6f4ea;color:#137333;font-family:monospace;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:700">OTP: ' + esc(m.otp_code) + '</span>' : '') + '</div><div style="font-size:13.5px;color:#475569;line-height:1.5">' + esc(m.preview) + '</div>' + (m.raw_key ? '<div><a href="/api/messages/' + encodeURIComponent(m.id) + '/raw" target="_blank" style="color:#1a73e8;font-size:12px;text-decoration:none;font-weight:500">Tải bản gốc .eml</a></div>' : '') + '</div>').join("");

    return new Response(
      '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="12"><title>MailVault Sovereign Inbox</title></head><body style="margin:0;background:#f6f8fc;color:#1f1f1f;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif"><header style="padding:14px 24px;background:#ffffff;border-bottom:1px solid #dadce0;display:flex;justify-content:space-between;align-items:center;gap:12px"><div style="display:flex;align-items:center;gap:10px"><strong style="color:#1a73e8;font-size:18px;letter-spacing:-0.02em">MailVault</strong><span style="font-size:12px;background:#e8f0fe;color:#1967d2;padding:3px 10px;border-radius:999px;font-weight:600">Sovereign Node v3</span></div><a href="/" style="padding:8px 16px;border-radius:999px;background:#1a73e8;color:#ffffff;text-decoration:none;font-size:13px;font-weight:600">Làm mới</a></header><main style="max-width:900px;margin:24px auto;padding:0 16px"><div style="background:#ffffff;border:1px solid #dadce0;border-radius:16px;overflow:hidden;box-shadow:0 2px 8px rgba(15,23,42,.04)">' + rowsHtml + '</div></main></body></html>',
      { headers: { "content-type": "text/html; charset=utf-8" } }
    );
  }
};
`;

interface ReleaseRow {
  version: string;
  channel: "stable" | "beta" | "canary";
  sha256: string;
  bundle_r2_key: string;
  size_bytes: number;
  changelog: string | null;
  published_at: string;
}

interface NodeRow {
  id: string;
  workspace_id: string;
  cf_account_id: string;
  worker_name: string;
  custom_domain: string | null;
  current_version: string | null;
  target_version: string | null;
  rollout_status: "IDLE" | "DEPLOYING" | "HEALTHY" | "FAILED";
  last_deployed_at: string | null;
  last_error: string | null;
  updated_at: string;
}

function toRelease(r: ReleaseRow): FleetRelease {
  return {
    version: r.version,
    channel: r.channel,
    sha256: r.sha256,
    sizeBytes: Number(r.size_bytes),
    changelog: r.changelog,
    publishedAt: r.published_at,
  };
}

function toNode(r: NodeRow): FleetNode {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    cfAccountId: r.cf_account_id,
    workerName: r.worker_name,
    customDomain: r.custom_domain,
    currentVersion: r.current_version,
    targetVersion: r.target_version,
    rolloutStatus: r.rollout_status,
    lastDeployedAt: r.last_deployed_at,
    lastError: r.last_error,
    updatedAt: r.updated_at,
  };
}

export async function listFleetReleases(db: D1Database): Promise<FleetRelease[]> {
  const { results } = await db
    .prepare(`SELECT * FROM fleet_releases ORDER BY published_at DESC LIMIT 30`)
    .all<ReleaseRow>();
  return (results ?? []).map(toRelease);
}

export async function publishFleetRelease(
  env: Env,
  input: PublishFleetReleaseInput,
): Promise<FleetRelease> {
  const src = input.scriptSource;
  if (!/\basync\s+fetch\s*\(|\bfetch\s*:\s*async\s*\(|\bfetch\s*\(/.test(src)) {
    throw badRequest("Fleet release bundle must export a fetch() handler.");
  }
  if (!/\basync\s+email\s*\(|\bemail\s*:\s*async\s*\(|\bemail\s*\(/.test(src)) {
    throw badRequest("Fleet release bundle must export an email() handler so customer mail is not lost.");
  }
  if (!/OWNER_ACCESS_KEY/.test(src)) {
    throw badRequest("Fleet release bundle must enforce OWNER_ACCESS_KEY authentication.");
  }
  const bytes = new TextEncoder().encode(src);
  const hash = await sha256Hex(bytes);
  const key = `fleet/releases/${input.version}/worker.mjs`;
  const now = nowIso();

  await env.MAIL_BUCKET.put(key, bytes, {
    httpMetadata: { contentType: "application/javascript+module" },
    customMetadata: { version: input.version, sha256: hash, channel: input.channel },
  });

  await env.DB.prepare(
    `INSERT INTO fleet_releases (version, channel, sha256, bundle_r2_key, size_bytes, changelog, published_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(version) DO UPDATE SET
       channel = excluded.channel,
       sha256 = excluded.sha256,
       bundle_r2_key = excluded.bundle_r2_key,
       size_bytes = excluded.size_bytes,
       changelog = excluded.changelog,
       published_at = excluded.published_at`,
  )
    .bind(input.version, input.channel, hash, key, bytes.byteLength, input.changelog ?? null, now)
    .run();

  return {
    version: input.version,
    channel: input.channel,
    sha256: hash,
    sizeBytes: bytes.byteLength,
    changelog: input.changelog ?? null,
    publishedAt: now,
  };
}

export async function getWorkspaceFleetNode(
  db: D1Database,
  workspaceId: string,
): Promise<FleetNode | null> {
  const row = await db
    .prepare(`SELECT * FROM fleet_nodes WHERE workspace_id = ?1`)
    .bind(workspaceId)
    .first<NodeRow>();
  return row ? toNode(row) : null;
}

export async function listFleetNodes(db: D1Database, limit = 100): Promise<FleetNode[]> {
  const { results } = await db
    .prepare(`SELECT * FROM fleet_nodes ORDER BY updated_at DESC LIMIT ?1`)
    .bind(Math.min(Math.max(limit, 1), 200))
    .all<NodeRow>();
  return (results ?? []).map(toNode);
}

async function loadReleaseBundle(
  env: Env,
  requestedVersion?: string,
): Promise<{ version: string; sha256: string; scriptSource: string }> {
  const row = requestedVersion
    ? await env.DB.prepare(`SELECT * FROM fleet_releases WHERE version = ?1`)
        .bind(requestedVersion)
        .first<ReleaseRow>()
    : await env.DB.prepare(
        `SELECT * FROM fleet_releases WHERE channel = 'stable' ORDER BY published_at DESC LIMIT 1`,
      ).first<ReleaseRow>();

  if (!row) {
    if (requestedVersion) {
      throw notFound(`Fleet release ${requestedVersion} not found.`);
    }
    const bytes = new TextEncoder().encode(BYOC_SOVEREIGN_WORKER_MJS);
    return {
      version: "3.0.0-sovereign",
      sha256: await sha256Hex(bytes),
      scriptSource: BYOC_SOVEREIGN_WORKER_MJS,
    };
  }

  const obj = await env.MAIL_BUCKET.get(row.bundle_r2_key);
  if (!obj) {
    throw new AppError(500, "BUNDLE_MISSING", `Signed bundle for ${row.version} is missing in R2.`);
  }
  const rawBytes = new Uint8Array(await obj.arrayBuffer());
  const actualHash = await sha256Hex(rawBytes);
  if (actualHash !== row.sha256) {
    throw new AppError(
      500,
      "BUNDLE_INTEGRITY_FAILED",
      `Checksum mismatch for fleet release ${row.version}; refusing upload.`,
    );
  }
  return {
    version: row.version,
    sha256: actualHash,
    scriptSource: new TextDecoder().decode(rawBytes),
  };
}

/**
 * Upload a signed Cloudflare Workers ES Module bundle directly to a customer's Cloudflare
 * account using the Cloudflare Workers Scripts multipart API (`PUT /workers/scripts/:name`).
 */
export async function deployWorkerBundleToCustomer(
  env: Env,
  workspaceId: string,
  input: FleetDeployInput & {
    ownerAccessKey?: string;
    zoneId?: string;
    attachR2?: boolean;
    isDataPlaneOwner?: boolean;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<{
  node: FleetNode;
  version: string;
  sha256: string;
  scriptUploaded: boolean;
  customDomainAttached: boolean;
  customDomainError: string | null;
}> {
  const conn = await env.DB.prepare(
    `SELECT cf_account_id, encrypted_token, d1_database_id, r2_ready FROM byoc_connections WHERE workspace_id = ?1`,
  )
    .bind(workspaceId)
    .first<{
      cf_account_id: string;
      encrypted_token: string | null;
      d1_database_id?: string | null;
      r2_ready?: number | null;
    }>();

  let token = input.apiToken?.trim() ?? "";
  if (!token && conn?.encrypted_token) {
    token = await decryptSecret(env, conn.encrypted_token, `workspace:${workspaceId}:byoc-cf-token`);
  }
  if (!token) {
    throw badRequest(
      "No Cloudflare API token available. Connect a Managed BYOC token or provide an ephemeral apiToken.",
    );
  }

  const accountId = input.accountId?.trim() || conn?.cf_account_id || "";
  if (!accountId || !/^[a-f0-9]{32}$/i.test(accountId)) {
    throw badRequest("A valid 32-character Cloudflare accountId is required to deploy Worker bundle.");
  }

  const workerName = input.workerName || "mail-vault";
  const hostAccount = env.CF_ACCOUNT_ID?.trim().toLowerCase();
  const hostWorker = (env.MAIL_WORKER_NAME?.trim() || "mail-vault").toLowerCase();
  if (hostAccount && accountId.toLowerCase() === hostAccount) {
    if (!input.isDataPlaneOwner) {
      throw new AppError(403, "HOST_ACCOUNT_FORBIDDEN", "Cannot deploy a BYOC Worker into the platform host account.");
    }
    if (workerName.toLowerCase() === hostWorker) {
      throw new AppError(
        403,
        "SELF_OVERWRITE_FORBIDDEN",
        `Refusing to overwrite the active platform control-plane Worker "${hostWorker}".`,
      );
    }
  }

  const bundle = await loadReleaseBundle(env, input.version);
  const now = nowIso();

  await env.DB.prepare(
    `INSERT INTO fleet_nodes (
       id, workspace_id, cf_account_id, worker_name, custom_domain, target_version,
       rollout_status, created_at, updated_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'DEPLOYING', ?7, ?7)
     ON CONFLICT(workspace_id) DO UPDATE SET
       cf_account_id = excluded.cf_account_id,
       worker_name = excluded.worker_name,
       custom_domain = COALESCE(excluded.custom_domain, fleet_nodes.custom_domain),
       target_version = excluded.target_version,
       rollout_status = 'DEPLOYING',
       last_error = NULL,
       updated_at = excluded.updated_at`,
  )
    .bind(newId(), workspaceId, accountId, workerName, input.customDomain ?? null, bundle.version, now)
    .run();

  const shouldBindR2 = input.attachR2 !== undefined ? input.attachR2 : Boolean(conn?.r2_ready);
  const effectiveD1Id = input.d1DatabaseId ?? conn?.d1_database_id ?? undefined;
  const bindings: Array<Record<string, unknown>> = [
    { type: "ai", name: "AI" },
    { type: "send_email", name: "EMAIL" },
    { type: "plain_text", name: "MAIL_WORKER_NAME", text: workerName },
    { type: "plain_text", name: "MAILVAULT_BUNDLE_VERSION", text: bundle.version },
    { type: "plain_text", name: "MAILVAULT_BUNDLE_SHA256", text: bundle.sha256 },
  ];
  if (shouldBindR2) {
    bindings.unshift({
      type: "r2_bucket",
      name: "MAIL_BUCKET",
      bucket_name: input.r2BucketName || "mail-vault-storage",
    });
  }
  if (effectiveD1Id) {
    bindings.push({ type: "d1", name: "DB", id: effectiveD1Id });
  }
  if (input.ownerAccessKey?.trim()) {
    bindings.push({ type: "secret_text", name: "OWNER_ACCESS_KEY", text: input.ownerAccessKey.trim() });
  }

  const metadata: Record<string, unknown> = {
    main_module: "worker.mjs",
    compatibility_date: DEFAULT_COMPAT_DATE,
    compatibility_flags: ["nodejs_compat"],
    bindings,
    observability: {
      enabled: true,
      redact_query_string: true,
      logs: { enabled: true, invocation_logs: true },
      traces: { enabled: true },
    },
  };
  if (!input.ownerAccessKey?.trim()) {
    // Preserve existing OWNER_ACCESS_KEY secret_text bindings when re-deploying without rotation.
    metadata.keep_bindings = ["secret_text"];
  }

  const form = new FormData();
  form.append(
    "metadata",
    new Blob([JSON.stringify(metadata)], { type: "application/json" }),
    "metadata.json",
  );
  form.append(
    "worker.mjs",
    new Blob([bundle.scriptSource], { type: "application/javascript+module" }),
    "worker.mjs",
  );

  const uploadRes = await fetchImpl(
    `${CF_API_BASE}/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(workerName)}`,
    {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(30_000),
    },
  );
  const uploadJson = (await uploadRes.json().catch(() => null)) as {
    success?: boolean;
    errors?: Array<{ message?: string }>;
  } | null;

  if (!uploadRes.ok || uploadJson?.success === false) {
    const errMsg = uploadJson?.errors?.[0]?.message ?? `Cloudflare Workers upload HTTP ${uploadRes.status}`;
    await env.DB.prepare(
      `UPDATE fleet_nodes SET rollout_status = 'FAILED', last_error = ?2, updated_at = ?3 WHERE workspace_id = ?1`,
    )
      .bind(workspaceId, errMsg.slice(0, 500), nowIso())
      .run();
    throw new AppError(502, "CF_WORKER_UPLOAD_FAILED", errMsg);
  }

  let customDomainAttached = false;
  let customDomainError: string | null = null;
  if (input.customDomain?.trim()) {
    const domainPayload: Record<string, unknown> = {
      hostname: input.customDomain.trim().toLowerCase(),
      service: workerName,
    };
    if (input.zoneId?.trim()) {
      domainPayload.zone_id = input.zoneId.trim();
    }
    const domRes = await fetchImpl(
      `${CF_API_BASE}/accounts/${encodeURIComponent(accountId)}/workers/domains`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(domainPayload),
        signal: AbortSignal.timeout(15_000),
      },
    ).catch((err: unknown) => {
      customDomainError = err instanceof Error ? err.message : "network error";
      return null;
    });
    if (domRes) {
      const domJson = (await domRes.json().catch(() => null)) as {
        success?: boolean;
        errors?: Array<{ message?: string }>;
      } | null;
      customDomainAttached = Boolean(domRes.ok && domJson?.success !== false);
      if (!customDomainAttached) {
        customDomainError = domJson?.errors?.[0]?.message ?? `HTTP ${domRes.status}`;
      }
    }
  }

  const finished = nowIso();
  const domainFailed = Boolean(input.customDomain?.trim() && !customDomainAttached);
  await env.DB.prepare(
    `UPDATE fleet_nodes
        SET current_version = ?2, target_version = ?2, rollout_status = ?4,
            last_deployed_at = ?3, last_error = ?5, updated_at = ?3
      WHERE workspace_id = ?1`,
  )
    .bind(
      workspaceId,
      bundle.version,
      finished,
      domainFailed ? "FAILED" : "HEALTHY",
      domainFailed ? (customDomainError ?? "Custom domain attachment failed").slice(0, 500) : null,
    )
    .run();

  const node = (await getWorkspaceFleetNode(env.DB, workspaceId))!;
  log.info("fleet_worker_bundle_deployed", {
    workspaceId,
    accountId,
    workerName,
    version: bundle.version,
    customDomainAttached,
    customDomainError,
  });
  return {
    node,
    version: bundle.version,
    sha256: bundle.sha256,
    scriptUploaded: true,
    customDomainAttached,
    customDomainError,
  };
}

/**
 * Rolling Fleet Auto-Updater: upgrades managed BYOC customer Worker nodes in bounded batches,
 * isolating per-customer failures so one revoked token never stalls the fleet rollout.
 */
export async function runRollingFleetUpgrade(
  env: Env,
  input: FleetRolloutInput,
  fetchImpl: typeof fetch = fetch,
): Promise<{
  targetVersion: string;
  dryRun: boolean;
  candidates: number;
  upgraded: string[];
  failed: Array<{ workspaceId: string; error: string }>;
}> {
  await loadReleaseBundle(env, input.targetVersion);

  const now = nowIso();
  const { results } = await env.DB.prepare(
    `SELECT n.workspace_id, n.cf_account_id, n.worker_name, n.custom_domain, n.current_version,
            c.d1_database_id, c.r2_ready, c.encrypted_node_key, c.zone_id
       FROM fleet_nodes n
       JOIN byoc_connections c ON c.workspace_id = n.workspace_id
       JOIN workspaces w ON w.id = n.workspace_id
       LEFT JOIN workspace_subscriptions s ON s.workspace_id = n.workspace_id
      WHERE c.storage_mode = 'MANAGED'
        AND c.encrypted_token IS NOT NULL
        AND COALESCE(n.current_version, '') <> ?1
        AND (
          w.mode = 'SELF_HOSTED'
          OR (
            s.plan IN ('PRO', 'TEAM', 'AGENCY')
            AND s.status IN ('ACTIVE', 'TRIALING')
            AND (s.current_period_end IS NULL OR s.current_period_end > ?3)
          )
        )
      ORDER BY n.updated_at ASC
      LIMIT ?2`,
  )
    .bind(input.targetVersion, input.batchSize, now)
    .all<{
      workspace_id: string;
      cf_account_id: string;
      worker_name: string;
      custom_domain: string | null;
      current_version: string | null;
      d1_database_id: string | null;
      r2_ready: number | null;
      encrypted_node_key: string | null;
    }>();

  const targets = results ?? [];
  if (input.dryRun) {
    return {
      targetVersion: input.targetVersion,
      dryRun: true,
      candidates: targets.length,
      upgraded: targets.map((t) => t.workspace_id),
      failed: [],
    };
  }

  const upgraded: string[] = [];
  const failed: Array<{ workspaceId: string; error: string }> = [];

  for (const target of targets) {
    try {
      let ownerAccessKey: string | undefined;
      if (target.encrypted_node_key) {
        // Abort upgrading this node instead of deploying without OWNER_ACCESS_KEY if decryption fails.
        ownerAccessKey = await decryptSecret(
          env,
          target.encrypted_node_key,
          `workspace:${target.workspace_id}:byoc-node-key`,
        );
      }
      await deployWorkerBundleToCustomer(
        env,
        target.workspace_id,
        {
          version: input.targetVersion,
          workerName: target.worker_name,
          accountId: target.cf_account_id,
          ...(target.custom_domain ? { customDomain: target.custom_domain } : {}),
          ...(target.d1_database_id ? { d1DatabaseId: target.d1_database_id } : {}),
          ...(ownerAccessKey ? { ownerAccessKey } : {}),
          attachR2: target.r2_ready !== 0,
          r2BucketName: "mail-vault-storage",
        },
        fetchImpl,
      );
      upgraded.push(target.workspace_id);
    } catch (err) {
      failed.push({
        workspaceId: target.workspace_id,
        error: err instanceof Error ? err.message : "upgrade failed",
      });
    }
  }

  return {
    targetVersion: input.targetVersion,
    dryRun: false,
    candidates: targets.length,
    upgraded,
    failed,
  };
}
