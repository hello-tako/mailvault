/**
 * Client for the MailVault Worker's gateway API (/gw/v1/*). Every request is HMAC-signed exactly
 * as apps/worker/src/gateway/signing.ts verifies it.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { SearchNode } from "./imap/search.js";
import { StopJob, type ClaimedJob, type ImportApi, type ImportResult } from "./importer/runner.js";

export interface Identity {
  aliasId: string;
  address: string;
  label: string | null;
  domainId: string;
  passwordId: string;
  scopes: Array<"imap" | "smtp">;
}

export interface Session {
  aliasId: string;
  passwordId: string;
}

export interface MailboxStatus {
  key: string;
  name: string;
  specialUse: string | null;
  labelId: string | null;
  uidvalidity: number;
  uidnext: number;
  messages: number;
  unseen: number;
}

export interface SelectResult {
  key: string;
  name: string;
  specialUse: string | null;
  uidvalidity: number;
  uidnext: number;
  seq: number;
  entries: Array<[number, number]>;
}

export interface MessageMeta {
  uid: number;
  id: string;
  size: number;
  internalDate: string;
  flags: number;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function sortedQuery(url: URL): string {
  const pairs: Array<[string, string]> = [];
  url.searchParams.forEach((value, key) => {
    if (!key.startsWith("gw_")) pairs.push([key, value]);
  });
  pairs.sort((x, y) => (x[0] === y[0] ? (x[1] < y[1] ? -1 : 1) : x[0] < y[0] ? -1 : 1));
  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
}

export function signParts(secret: string, method: string, url: URL, body: Buffer) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const nonce = randomBytes(18).toString("base64url");
  const bodyHash = createHash("sha256").update(body).digest("hex");
  const canonical = [method.toUpperCase(), url.pathname, sortedQuery(url), timestamp, nonce, bodyHash].join("\n");
  const signature = createHmac("sha256", secret).update(canonical).digest("hex");
  return { timestamp, nonce, signature };
}

export class WorkerApi {
  constructor(
    private readonly base: string,
    private readonly secret: string,
    private readonly timeoutMs = 25_000,
  ) {}

  private async request(
    method: "GET" | "POST",
    path: string,
    opts: { json?: unknown; raw?: Buffer; query?: URLSearchParams; timeoutMs?: number } = {},
  ): Promise<Response> {
    const url = new URL(`${this.base}${path}`);
    if (opts.query) opts.query.forEach((v, k) => url.searchParams.append(k, v));
    const body = opts.raw ?? (opts.json === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(opts.json)));
    const sig = signParts(this.secret, method, url, body);
    let lastErr: unknown;
    // Reads retry once on a network error; writes never retry here (the caller decides).
    const attempts = method === "GET" || path.endsWith("/select") || path.endsWith("/meta") || path.endsWith("/raw") ? 2 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const s = attempt === 0 ? sig : signParts(this.secret, method, url, body);
      try {
        return await fetch(url, {
          method,
          body: method === "GET" ? undefined : new Uint8Array(body),
          headers: {
            "x-mv-gw-timestamp": s.timestamp,
            "x-mv-gw-nonce": s.nonce,
            "x-mv-gw-signature": s.signature,
            "content-type": opts.raw ? "message/rfc822" : "application/json",
            "user-agent": "mailvault-gateway/0.1",
          },
          signal: AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs),
        });
      } catch (err) {
        lastErr = err;
      }
    }
    throw new ApiError(0, "UNREACHABLE", lastErr instanceof Error ? lastErr.message : "Worker unreachable");
  }

  private async json<T>(res: Response): Promise<T> {
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      const err = (body as { error?: { code?: string; message?: string } } | null)?.error;
      throw new ApiError(res.status, err?.code ?? `HTTP_${res.status}`, err?.message ?? text.slice(0, 200));
    }
    return body as T;
  }

  // ---- Gmail-exit importer (src/importer). A 409 STOP means paused/cancelled/lease lost.

  private async importCall<T>(path: string, opts: { json?: unknown; raw?: Buffer; query?: URLSearchParams; timeoutMs?: number }): Promise<T> {
    const res = await this.request("POST", path, opts);
    if (res.status === 409) {
      const body = (await res.json().catch(() => ({}))) as { error?: { code?: string }; status?: string };
      if (body.error?.code === "STOP") throw new StopJob(body.status ?? "stopped");
      throw new ApiError(409, body.error?.code ?? "CONFLICT", "conflict");
    }
    return this.json<T>(res);
  }

  async importClaim(worker: string, maxConcurrent: number): Promise<ClaimedJob | null> {
    return (await this.importCall<{ job: ClaimedJob | null }>("/gw/v1/import/claim", { json: { worker, maxConcurrent } })).job;
  }

  async importProgress(p: Parameters<ImportApi["progress"]>[0]): Promise<void> {
    await this.importCall("/gw/v1/import/progress", { json: p });
  }

  async importKnown(jobId: string, worker: string, messageIds: string[]): Promise<string[]> {
    return (await this.importCall<{ known: string[] }>("/gw/v1/import/known", { json: { jobId, worker, messageIds } })).known;
  }

  async importMessage(
    jobId: string,
    worker: string,
    pos: { folder: string; uid: number; flags: string[]; internalDate: string | null; archive: boolean },
    raw: Buffer,
  ): Promise<ImportResult> {
    const query = new URLSearchParams({ jobId, worker, folder: pos.folder, uid: String(pos.uid) });
    if (pos.flags.length) query.set("flags", pos.flags.join(","));
    if (pos.internalDate) query.set("internalDate", pos.internalDate);
    if (pos.archive) query.set("archive", "1");
    return (await this.importCall<{ result: ImportResult }>("/gw/v1/import/message", { raw, query, timeoutMs: 90_000 })).result;
  }

  async importFinish(jobId: string, worker: string, outcome: "done" | "failed" | "retry", errorCode?: string, errorDetail?: string): Promise<void> {
    await this.importCall("/gw/v1/import/finish", {
      json: { jobId, worker, outcome, ...(errorCode ? { errorCode } : {}), ...(errorDetail ? { errorDetail: errorDetail.slice(0, 300) } : {}) },
    });
  }

  /** The runner's view of these calls. */
  importApi(): ImportApi {
    return {
      progress: (p) => this.importProgress(p),
      known: (j, w, ids) => this.importKnown(j, w, ids),
      message: (j, w, pos, raw) => this.importMessage(j, w, pos, raw),
      finish: (j, w, o, c, d) => this.importFinish(j, w, o, c, d),
    };
  }

  async health(): Promise<{ ok: boolean; version: string; seq: number; purge: boolean }> {
    return this.json(await this.request("GET", "/gw/v1/health", { timeoutMs: 8000 }));
  }

  async changes(): Promise<number> {
    return (await this.json<{ seq: number }>(await this.request("GET", "/gw/v1/changes", { timeoutMs: 8000 }))).seq;
  }

  async auth(input: {
    username: string;
    password: string;
    proto: "imap" | "smtp";
    remoteIp: string;
    client?: string | null;
  }): Promise<{ ok: true; identity: Identity } | { ok: false; outcome: string }> {
    const res = await this.request("POST", "/gw/v1/auth", { json: input });
    if (res.status === 401) return (await res.json()) as { ok: false; outcome: string };
    return this.json(res);
  }

  async mailboxes(s: Session): Promise<{ mailboxes: MailboxStatus[]; seq: number }> {
    return this.json(await this.request("POST", "/gw/v1/mailboxes", { json: s }));
  }

  async select(s: Session, mailbox: string, force = false): Promise<SelectResult> {
    return this.json(await this.request("POST", "/gw/v1/mailbox/select", { json: { ...s, mailbox, force } }));
  }

  async createMailbox(s: Session, name: string): Promise<{ key: string; name: string }> {
    return this.json(await this.request("POST", "/gw/v1/mailbox/create", { json: { ...s, name } }));
  }

  async meta(s: Session, mailbox: string, uids: number[]): Promise<MessageMeta[]> {
    const out: MessageMeta[] = [];
    for (let i = 0; i < uids.length; i += 1000) {
      const res = await this.json<{ messages: MessageMeta[] }>(
        await this.request("POST", "/gw/v1/messages/meta", { json: { ...s, mailbox, uids: uids.slice(i, i + 1000) } }),
      );
      out.push(...res.messages);
    }
    return out;
  }

  async raw(s: Session, mailbox: string, uid: number): Promise<Buffer> {
    const res = await this.request("POST", "/gw/v1/messages/raw", { json: { ...s, mailbox, uid }, timeoutMs: 60_000 });
    if (!res.ok) await this.json(res);
    return Buffer.from(await res.arrayBuffer());
  }

  async store(s: Session, mailbox: string, uids: number[], mode: "add" | "remove" | "set", flags: number) {
    const all: Array<[number, number]> = [];
    for (let i = 0; i < uids.length; i += 2000) {
      const res = await this.json<{ flags: Array<[number, number]>; seq: number }>(
        await this.request("POST", "/gw/v1/messages/store", {
          json: { ...s, mailbox, uids: uids.slice(i, i + 2000), mode, flags },
        }),
      );
      all.push(...res.flags);
    }
    return all;
  }

  async copy(s: Session, mailbox: string, target: string, uids: number[], move: boolean) {
    return this.json<{ uidvalidity: number; mapping: Array<[number, number]> }>(
      await this.request("POST", "/gw/v1/messages/copy", { json: { ...s, mailbox, target, uids, move }, timeoutMs: 60_000 }),
    );
  }

  async expunge(s: Session, mailbox: string, uids: number[] | null) {
    return this.json<{ purged: number; moved: number }>(
      await this.request("POST", "/gw/v1/messages/expunge", { json: { ...s, mailbox, uids }, timeoutMs: 60_000 }),
    );
  }

  async search(s: Session, mailbox: string, query: SearchNode): Promise<number[]> {
    return (await this.json<{ uids: number[] }>(await this.request("POST", "/gw/v1/messages/search", { json: { ...s, mailbox, query } }))).uids;
  }

  async submit(
    s: Session,
    envelope: { mailFrom: string; rcptTo: string[] },
    raw: Buffer,
  ): Promise<{ ok: true; messageId: string | null; status: string } | { ok: false; smtpCode: number; code: string; message: string }> {
    const query = new URLSearchParams({ aliasId: s.aliasId, passwordId: s.passwordId, mailFrom: envelope.mailFrom });
    for (const r of envelope.rcptTo) query.append("rcpt", r);
    const res = await this.request("POST", "/gw/v1/submit", { raw, query, timeoutMs: 90_000 });
    if (res.status === 422 || res.status === 413) return (await res.json()) as { ok: false; smtpCode: number; code: string; message: string };
    return this.json(res);
  }

  /** Signed WebSocket URL for /gw/v1/live (signature in the query string). */
  liveUrl(): string {
    const url = new URL(`${this.base}/gw/v1/live`);
    const sig = signParts(this.secret, "GET", url, Buffer.alloc(0));
    url.searchParams.set("gw_ts", sig.timestamp);
    url.searchParams.set("gw_nonce", sig.nonce);
    url.searchParams.set("gw_sig", sig.signature);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.toString();
  }
}
