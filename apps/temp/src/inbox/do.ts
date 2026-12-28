import { DurableObject } from "cloudflare:workers";
import { b64Encode, b64urlDecode } from "../crypto";
import { type SealedHead, importSealPublic, sealer } from "../seal";
import { verifySecret } from "../token";
import type { Env } from "../env";
import type { ErrorCode } from "../errors";
import { LIMITS } from "../config";
import { FLAG } from "../ingest/sender-policy";
import { type DeliverInput, type Hello, type Mode, type ServerFrame, type Summary, WS_CLOSE } from "./protocol";

/**
 * One SQLite Durable Object per inbox (DESIGN.md §5–§7, §9.1).
 * - No secondary indexes, no AUTOINCREMENT (every index entry is a billed row write).
 * - workerd reports 2 rows written per CREATE TABLE (REVIEW.md H2), so `msg` is created
 *   lazily on the first delivery and every RPC returns the cursor counts it really spent,
 *   plus the rows its eventual purge will write (`purgeRows`), so the budget meter can hold
 *   them in reserve.
 * - Expiry lives in the alarm only; extend = 1 setAlarm, nothing else.
 * - Schema is created lazily in init(), so a delivery to an invented address never writes.
 * - WebSocket hibernation with a protocol-level ping/pong auto-response.
 */
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS inbox (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    address TEXT NOT NULL, domain TEXT NOT NULL,
    token_hash BLOB NOT NULL, tier TEXT NOT NULL DEFAULT 'anon',
    created_at INTEGER NOT NULL, hard_cap_at INTEGER NOT NULL, ttl INTEGER NOT NULL,
    lang TEXT, creator TEXT,
    seal_pub BLOB
  )`,
  `CREATE TABLE IF NOT EXISTS msg (
    id INTEGER PRIMARY KEY,
    received_at INTEGER NOT NULL,
    from_addr TEXT, from_name TEXT, subject TEXT, preview TEXT,
    otp TEXT, otp_conf REAL, links TEXT, auth TEXT,
    flags INTEGER NOT NULL DEFAULT 0,
    size INTEGER NOT NULL,
    raw BLOB, head BLOB
  )`,
];

interface Meta {
  address: string;
  domain: string;
  tokenHash: Uint8Array;
  createdAt: number;
  hardCapAt: number;
  ttl: number;
  lang: string | null;
  /** inbox public key (Sealed Inbox, T3); null for an unsealed inbox */
  sealPub: Uint8Array | null;
}

export type Fail = { ok: false; code: ErrorCode };

/**
 * Rows a purge (deleteAll) is assumed to write, reserved when the data is created. Deletes
 * bill as row writes; we count the schema rows too, to be safe: inbox row + its 2 schema
 * rows + deleteAlarm; each message row; the msg table's 2 schema rows.
 */
export const PURGE_ROWS = { inbox: 4, msgTable: 2, msg: 1 } as const;
export interface InitArgs {
  address: string;
  domain: string;
  tokenHash: Uint8Array;
  ttlSec: number;
  hardCapSec: number;
  lang: string;
  creator: string | null;
  /** raw P-256 public key (already validated by the worker) → sealed inbox */
  sealPub?: Uint8Array | null;
  now?: number;
}

type MsgRow = {
  id: number;
  received_at: number;
  from_addr: string | null;
  from_name: string | null;
  subject: string | null;
  preview: string | null;
  otp: string | null;
  otp_conf: number | null;
  links: string | null;
  auth: string | null;
  flags: number;
  size: number;
  head?: ArrayBuffer | null;
};

function parseAuth(s: string | null): Summary["auth"] {
  const out: Summary["auth"] = { spf: null, dkim: null, dmarc: null };
  for (const kv of (s || "").split(";")) {
    const [k, v] = kv.split("=");
    if (k === "spf" || k === "dkim" || k === "dmarc") out[k] = v || null;
  }
  return out;
}

export function rowToSummary(r: MsgRow): Summary {
  const hidden = r.flags & FLAG.hiddenBank ? "bank" : r.flags & FLAG.hiddenGov ? "gov" : null;
  return {
    id: r.id,
    at: r.received_at,
    from: { name: r.from_name, addr: r.from_addr },
    subject: r.subject ?? "",
    preview: r.preview ?? "",
    otp: r.otp ? { code: r.otp, conf: r.otp_conf ?? 0 } : null,
    links: r.links ? (JSON.parse(r.links) as Summary["links"]) : [],
    auth: parseAuth(r.auth),
    size: r.size,
    hidden,
    spoof: !!(r.flags & FLAG.spoof),
    needsClientParse: !!(r.flags & FLAG.needsClientParse),
    ...(r.head ? { sealed: b64Encode(new Uint8Array(r.head)) } : {}),
  };
}

const MSG_COLS = "id, received_at, from_addr, from_name, subject, preview, otp, otp_conf, links, auth, flags, size";


export class TempInbox extends DurableObject<Env> {
  private sql: SqlStorage;
  private meta: Meta | null | undefined; // undefined = not loaded yet
  private hasMsg: boolean | undefined; // msg table exists (created on first delivery)
  private hasHead: boolean | undefined; // msg table has the sealed `head` column
  private sealKey: Promise<CryptoKey> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Keep-alive pings never wake the object (DESIGN.md §6).
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private load(): Meta | null {
    if (this.meta !== undefined) return this.meta;
    const t = this.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='inbox'").toArray();
    if (!t.length) return (this.meta = null);
    // SELECT * so inboxes created before the seal_pub column existed still load
    const row = this.sql
      .exec<{ address: string; domain: string; token_hash: ArrayBuffer; created_at: number; hard_cap_at: number; ttl: number; lang: string | null; seal_pub?: ArrayBuffer | null }>(
        "SELECT * FROM inbox WHERE id = 1",
      )
      .toArray()[0];
    if (!row) return (this.meta = null);
    this.meta = {
      address: row.address,
      domain: row.domain,
      tokenHash: new Uint8Array(row.token_hash),
      createdAt: row.created_at,
      hardCapAt: row.hard_cap_at,
      ttl: row.ttl,
      lang: row.lang,
      sealPub: row.seal_pub ? new Uint8Array(row.seal_pub) : null,
    };
    return this.meta;
  }

  /** Returns the live inbox or a failure; purges on the spot when past expiry. */
  private async live(secret?: Uint8Array | null): Promise<{ meta: Meta; expiresAt: number } | Fail> {
    const meta = this.load();
    if (!meta) return { ok: false, code: "inbox_expired" };
    const expiresAt = await this.ctx.storage.getAlarm();
    if (expiresAt === null || Date.now() >= expiresAt) {
      await this.purgeNow();
      return { ok: false, code: "inbox_expired" };
    }
    if (secret !== undefined) {
      if (!secret || !(await verifySecret(secret, meta.tokenHash))) return { ok: false, code: "unauthorized" };
    }
    return { meta, expiresAt };
  }

  private extendsLeft(meta: Meta, expiresAt: number, mode: Mode): number {
    const used = Math.max(0, Math.round((expiresAt - meta.createdAt - meta.ttl * 1000) / (LIMITS.extendSec * 1000)));
    const byCap = Math.floor((meta.hardCapAt - expiresAt) / (LIMITS.extendSec * 1000));
    const byMode = mode === "AMBER" ? Math.max(0, 1 - used) : Number.POSITIVE_INFINITY;
    return Math.max(0, Math.min(byCap, byMode));
  }

  private msgTable(): boolean {
    if (this.hasMsg === undefined) {
      const t = this.sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='msg'").toArray()[0];
      this.hasMsg = !!t;
      this.hasHead = !!t && /\bhead\b/.test(t.sql);
    }
    return this.hasMsg;
  }

  private cols(): string {
    return this.msgTable() && this.hasHead ? `${MSG_COLS}, head` : MSG_COLS;
  }

  async init(a: InitArgs): Promise<{ ok: true; createdAt: number; expiresAt: number; hardCapAt: number; rowsWritten: number; purgeRows: number } | Fail> {
    if (this.load()) return { ok: false, code: "bad_request" }; // address collision: caller regenerates
    const now = a.now ?? Date.now();
    const expiresAt = now + a.ttlSec * 1000;
    const hardCapAt = now + a.hardCapSec * 1000;
    // Alarm first (REVIEW.md M6): if anything after it fails, the alarm still purges whatever
    // was written. Inserting first could leave a row with no alarm, which nothing would ever
    // delete because invented/expired addresses never reach the object again.
    await this.ctx.storage.setAlarm(expiresAt);
    const schemaRows = this.sql.exec(SCHEMA[0]!).rowsWritten;
    const cur = this.sql.exec(
      "INSERT INTO inbox (id, address, domain, token_hash, created_at, hard_cap_at, ttl, lang, creator, seal_pub) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      a.address,
      a.domain,
      a.tokenHash,
      now,
      hardCapAt,
      a.ttlSec,
      a.lang,
      a.creator,
      a.sealPub ?? null,
    );
    this.meta = { address: a.address, domain: a.domain, tokenHash: a.tokenHash, createdAt: now, hardCapAt, ttl: a.ttlSec, lang: a.lang, sealPub: a.sealPub ?? null };
    return { ok: true, createdAt: now, expiresAt, hardCapAt, rowsWritten: schemaRows + cur.rowsWritten + 1, purgeRows: PURGE_ROWS.inbox };
  }

  private summaries(): Summary[] {
    if (!this.msgTable()) return [];
    return this.sql.exec<MsgRow>(`SELECT ${this.cols()} FROM msg ORDER BY id DESC`).toArray().map(rowToSummary);
  }

  /** WebSocket attach: the worker has already authenticated create; resume is verified here. */
  async fetch(req: Request): Promise<Response> {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("expected websocket", { status: 426 });
    const secretHdr = req.headers.get("x-mvt-secret");
    const secret = secretHdr ? b64urlDecode(secretHdr) : null;
    const mode = (req.headers.get("x-mvt-mode") as Mode) || "GREEN";
    const st = await this.live(secret);
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    const headers = new Headers({ "sec-websocket-protocol": "mvtemp.v1" });
    if ("ok" in st) {
      // Accept then close with a reason so the browser can read the code (a failed
      // handshake hides the HTTP status from JS).
      server.accept();
      server.send(JSON.stringify({ t: "error", code: st.code } satisfies ServerFrame));
      server.close(st.code === "inbox_expired" ? WS_CLOSE.expired : WS_CLOSE.unauthorized, st.code);
      return new Response(null, { status: 101, webSocket: client, headers });
    }
    this.ctx.acceptWebSocket(server);
    const hello: Hello = {
      t: "hello",
      address: st.meta.address,
      token: req.headers.get("x-mvt-token") || undefined,
      createdAt: st.meta.createdAt,
      expiresAt: st.expiresAt,
      hardCapAt: st.meta.hardCapAt,
      mode,
      domains: (req.headers.get("x-mvt-domains") || "").split(",").filter(Boolean),
      messages: this.summaries(),
      extendsLeft: this.extendsLeft(st.meta, st.expiresAt, mode),
      sealed: !!st.meta.sealPub,
    };
    server.send(JSON.stringify(hello));
    return new Response(null, { status: 101, webSocket: client, headers });
  }

  private broadcast(frame: ServerFrame): void {
    const s = JSON.stringify(frame);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(s);
      } catch {
        /* socket gone */
      }
    }
  }

  private sealPublic(meta: Meta): Promise<CryptoKey> {
    this.sealKey ??= importSealPublic(meta.sealPub!);
    return this.sealKey;
  }

  /**
   * Stores one message. A sealed inbox (T3) encrypts the summary (`head`) and the raw MIME
   * before anything is written: what lands in SQLite for it is the
   * sender's domain, the auth verdict, size, flags and ciphertext. Row writes are identical to
   * an unsealed message (same single INSERT).
   */
  async deliver(m: DeliverInput): Promise<{ ok: true; id: number; rowsWritten: number; purgeRows: number; firstFromSender: boolean; sealedMs?: number } | Fail> {
    const st = await this.live();
    if ("ok" in st) return { ok: false, code: st.code === "inbox_expired" ? "not_found" : st.code };
    let schemaRows = 0;
    if (!this.msgTable()) {
      schemaRows = this.sql.exec(SCHEMA[1]!).rowsWritten;
      this.hasMsg = true;
      this.hasHead = true;
    }
    const agg = this.sql.exec<{ c: number; s: number }>("SELECT count(*) AS c, coalesce(sum(size), 0) AS s FROM msg").one();
    if (agg.c >= LIMITS.maxMessages || agg.s + m.size > LIMITS.maxTotalRaw) return { ok: false, code: "rate_limited" };
    const firstFromSender = !m.senderDomain || this.sql.exec("SELECT 1 FROM msg WHERE from_addr LIKE ? LIMIT 1", `%@${m.senderDomain}`).toArray().length === 0;
    const auth = `spf=${m.auth.spf ?? ""};dkim=${m.auth.dkim ?? ""};dmarc=${m.auth.dmarc ?? ""}`;
    const meta = st.meta;
    const hiddenSender = !!(m.flags & (FLAG.hiddenBank | FLAG.hiddenGov));
    const sealed = !!meta.sealPub && this.hasHead === true && !hiddenSender;
    let row: { fromAddr: string | null; fromName: string | null; subject: string; preview: string; otp: DeliverInput["otp"]; links: DeliverInput["links"]; raw: Uint8Array | null; head: Uint8Array | null };
    let sealedMs: number | undefined;
    if (sealed) {
      const t0 = performance.now();
      const sl = await sealer(await this.sealPublic(meta), meta.address);
      const head: SealedHead = { fromName: m.fromName, fromAddr: m.fromAddr, subject: m.subject, preview: m.preview, otp: m.otp, links: m.links };
      const enc = new TextEncoder();
      const headCt = await sl.seal("head", enc.encode(JSON.stringify(head)));
      const rawCt = m.raw ? await sl.seal("raw", m.raw) : null;
      sealedMs = performance.now() - t0;
      row = { fromAddr: m.senderDomain ? `@${m.senderDomain}` : null, fromName: null, subject: "", preview: "", otp: null, links: [], raw: rawCt, head: headCt };
    } else {
      row = { fromAddr: m.fromAddr, fromName: m.fromName, subject: m.subject, preview: m.preview, otp: m.otp, links: m.links, raw: m.raw, head: null };
    }
    const insertCols = this.hasHead ? "received_at, from_addr, from_name, subject, preview, otp, otp_conf, links, auth, flags, size, raw, head" : "received_at, from_addr, from_name, subject, preview, otp, otp_conf, links, auth, flags, size, raw";
    const vals: (string | number | null | Uint8Array)[] = [
      m.at,
      row.fromAddr,
      row.fromName,
      row.subject,
      row.preview,
      row.otp?.code ?? null,
      row.otp?.conf ?? null,
      row.links.length ? JSON.stringify(row.links) : null,
      auth,
      m.flags,
      m.size,
      row.raw,
    ];
    if (this.hasHead) vals.push(row.head);
    const cur = this.sql.exec(`INSERT INTO msg (${insertCols}) VALUES (${vals.map(() => "?").join(", ")})`, ...vals);
    const id = this.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
    const stored = this.sql.exec<MsgRow>(`SELECT ${this.cols()} FROM msg WHERE id = ?`, id).one();
    const summary = rowToSummary(stored);
    if (row.raw && row.raw.byteLength <= LIMITS.wsRawBytes + 256) summary.raw = b64Encode(row.raw);
    this.broadcast({ t: "mail", m: summary });
    return { ok: true, id, rowsWritten: schemaRows + cur.rowsWritten, purgeRows: PURGE_ROWS.msg + (schemaRows ? PURGE_ROWS.msgTable : 0), firstFromSender, sealedMs };
  }

  async list(secret: Uint8Array, mode: Mode = "GREEN") {
    const st = await this.live(secret);
    if ("ok" in st) return st;
    const messages = this.summaries();
    return {
      ok: true as const,
      address: st.meta.address,
      createdAt: st.meta.createdAt,
      expiresAt: st.expiresAt,
      hardCapAt: st.meta.hardCapAt,
      extendsLeft: this.extendsLeft(st.meta, st.expiresAt, mode),
      etag: `"${messages[0]?.id ?? 0}.${st.expiresAt}"`,
      messages,
    };
  }

  async raw(secret: Uint8Array, id: number): Promise<{ ok: true; raw: ArrayBuffer; sealed: boolean } | Fail> {
    const st = await this.live(secret);
    if ("ok" in st) return st;
    if (!this.msgTable()) return { ok: false, code: "not_found" };
    const r = this.sql.exec<{ raw: ArrayBuffer | null }>("SELECT raw FROM msg WHERE id = ?", id).toArray()[0];
    if (!r || !r.raw) return { ok: false, code: "not_found" };
    return { ok: true, raw: r.raw, sealed: !!st.meta.sealPub };
  }

  async extend(secret: Uint8Array, mode: Mode = "GREEN"): Promise<{ ok: true; expiresAt: number; extendsLeft: number; rowsWritten: number } | Fail> {
    const st = await this.live(secret);
    if ("ok" in st) return st;
    if (this.extendsLeft(st.meta, st.expiresAt, mode) <= 0) return { ok: false, code: "extend_cap" };
    const expiresAt = Math.min(st.expiresAt + LIMITS.extendSec * 1000, st.meta.hardCapAt);
    await this.ctx.storage.setAlarm(expiresAt);
    this.broadcast({ t: "extended", expiresAt });
    return { ok: true, expiresAt, extendsLeft: this.extendsLeft(st.meta, expiresAt, mode), rowsWritten: 1 };
  }

  /** Claim info for the MailVault funnel: suggested local-part words + locale. */
  async claimInfo(secret: Uint8Array): Promise<{ ok: true; address: string; lang: string | null } | Fail> {
    const st = await this.live(secret);
    if ("ok" in st) return st;
    return { ok: true, address: st.meta.address, lang: st.meta.lang };
  }

  async purge(secret: Uint8Array | null, force = false): Promise<{ ok: true } | Fail> {
    if (!force) {
      const st = await this.live(secret);
      if ("ok" in st) return st.code === "inbox_expired" ? { ok: true } : st;
    }
    await this.purgeNow(WS_CLOSE.replaced);
    return { ok: true };
  }

  private async purgeNow(code: number = WS_CLOSE.expired): Promise<void> {
    this.broadcast({ t: "expired" });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(code, "expired");
      } catch {
        /* already closed */
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.meta = null;
    this.hasMsg = undefined;
    this.hasHead = undefined;
    this.sealKey = null;
  }

  /**
   * Expiry. If the purge throws (for example the account ran out of DO rows written), the
   * address is parked in D1 `purge_retry` (D1 has its own quota) and the error is rethrown so
   * the platform retries the alarm too. The 5-minute cron re-drives parked purges, so a lost
   * alarm cannot leave mail behind once quotas recover (REVIEW.md M6).
   */
  async alarm(): Promise<void> {
    const address = this.meta?.address ?? this.load()?.address ?? null;
    try {
      await this.purgeNow(WS_CLOSE.expired);
    } catch (e) {
      if (address) {
        try {
          await this.env.TEMP_DB.prepare("INSERT INTO purge_retry (address, due_at, tries) VALUES (?, ?, 0) ON CONFLICT(address) DO NOTHING")
            .bind(address, Date.now())
            .run();
        } catch {
          /* D1 down too: the platform alarm retry is all that is left */
        }
      }
      throw e;
    }
    this.env.TEMP_EVENTS?.writeDataPoint({ blobs: ["purge"], doubles: [1], indexes: ["purge"] });
  }

  /** Cron backstop for a parked purge (see alarm()). Always deletes; no token needed. */
  async forcePurge(): Promise<{ ok: true }> {
    await this.purgeNow(WS_CLOSE.expired);
    return { ok: true };
  }

  /**
   * App frames (keep-alive "ping" never reaches here: it is an auto-response). Each incoming
   * message is billed as 1/20 DO request, so one valid inbox could flood frames and push the
   * whole account toward RED. A socket gets LIMITS.wsFrameCap frames for its lifetime, then is
   * closed with 4429 (REVIEW.md M5). The count lives in the socket attachment, which
   * survives hibernation and costs no storage writes.
   */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const seen = ((ws.deserializeAttachment() as { n?: number } | null)?.n ?? 0) + 1;
    if (seen > LIMITS.wsFrameCap) {
      try {
        ws.close(WS_CLOSE.rateLimited, "rate_limited");
      } catch {
        /* closed */
      }
      return;
    }
    ws.serializeAttachment({ n: seen });
    if (typeof message !== "string" || message.length > 2048) return;
    try {
      const f = JSON.parse(message) as { t?: string; e?: [string, string][] };
      if (f.t !== "ev" || !Array.isArray(f.e)) return;
      const allowed = new Set(["otp_copied", "link_opened", "cta_click", "claim_click", "expired_seen", "first_mail"]);
      for (const [n, w] of f.e.slice(0, 10)) {
        if (!allowed.has(n)) continue;
        this.env.TEMP_EVENTS?.writeDataPoint({ blobs: ["ev", n, String(w ?? "").slice(0, 24)], doubles: [1], indexes: [n] });
      }
    } catch {
      /* ignore junk */
    }
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "bye");
    } catch {
      /* closed */
    }
  }
}
