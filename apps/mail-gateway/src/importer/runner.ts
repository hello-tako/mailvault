/**
 * One import job, start to finish (or until it is paused, cancelled, or the process stops).
 *
 * The source is only ever READ: folders are opened with EXAMINE semantics and bodies fetched
 * with BODY.PEEK, so the user's Gmail keeps its \Seen flags exactly as they were.
 *
 * Order: INBOX first (lands in the inbox), then — for scope "all" — the rest, filed archived.
 * On Gmail, "All Mail" (\All) holds every message once, so it is the only other folder read;
 * elsewhere every selectable folder except Trash/Junk/Drafts is read. A message that sits in
 * two folders (Gmail labels) is stored once: Message-ID dedupe on the Worker.
 *
 * Every step reports back to the Worker, which keeps the cursor; a crash anywhere resumes
 * after the last UID the Worker acknowledged.
 */
import { log } from "../log.js";

export interface ClaimedJob {
  id: string;
  aliasAddress: string;
  host: string;
  port: number;
  security: "tls" | "starttls";
  username: string;
  password: string;
  scope: "inbox" | "all";
  sinceDate: string | null;
  maxMessages: number;
  processed: number;
  leaseMs: number;
  folders: Array<{ folder: string; uidvalidity: number; lastUid: number }>;
}

export interface SourceFolder {
  path: string;
  specialUse: string | null;
  noselect: boolean;
}

export interface SourceEnvelope {
  uid: number;
  size: number;
  flags: string[];
  internalDate: string | null;
  messageId: string | null;
}

/** What the runner needs from an IMAP source; source.ts implements it on imapflow. */
export interface SourceSession {
  listFolders(): Promise<SourceFolder[]>;
  /** Open read-only; returns the folder's UIDVALIDITY. */
  open(path: string): Promise<{ uidvalidity: number }>;
  /** All UIDs in the open folder (on/after sinceDate when given), ascending. */
  searchUids(sinceDate: string | null): Promise<number[]>;
  envelopes(uids: number[]): Promise<SourceEnvelope[]>;
  raw(uid: number): Promise<Buffer>;
  close(): Promise<void>;
}

export type ImportResult = "stored" | "duplicate" | "rejected" | "limit";

/** What the runner needs from the Worker; api.ts implements it on the signed /gw/v1 API. */
export interface ImportApi {
  progress(p: {
    jobId: string;
    worker: string;
    folder?: string;
    uidvalidity?: number;
    folderTotal?: number;
    skippedLarge?: number;
    skippedDuplicate?: number;
    failed?: number;
    lastUid?: number;
  }): Promise<void>;
  known(jobId: string, worker: string, messageIds: string[]): Promise<string[]>;
  message(
    jobId: string,
    worker: string,
    pos: { folder: string; uid: number; flags: string[]; internalDate: string | null; archive: boolean },
    raw: Buffer,
  ): Promise<ImportResult>;
  finish(jobId: string, worker: string, outcome: "done" | "failed" | "retry", errorCode?: string, errorDetail?: string): Promise<void>;
}

/** Thrown by the api when the Worker answers 409 STOP: paused, cancelled, or lease lost. */
export class StopJob extends Error {
  constructor(readonly status: string) {
    super(`stop: ${status}`);
    this.name = "StopJob";
  }
}

export interface RunOptions {
  worker: string;
  /** Messages per second, per job (politeness toward Gmail and the Worker). */
  maxPerSecond: number;
  maxMessageBytes: number;
  batchSize: number;
  /** Abort between messages when the process is shutting down. */
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}

const SKIP_SPECIAL = new Set(["\\Trash", "\\Junk", "\\Drafts", "\\Flagged", "\\Important"]);

/** Which folders to read, in order, and whether each lands archived. */
export function planFolders(folders: SourceFolder[], scope: "inbox" | "all"): Array<{ path: string; archive: boolean }> {
  const selectable = folders.filter((f) => !f.noselect);
  const inbox = selectable.find((f) => f.path.toUpperCase() === "INBOX");
  const plan: Array<{ path: string; archive: boolean }> = inbox ? [{ path: inbox.path, archive: false }] : [];
  if (scope === "inbox") return plan;
  const all = selectable.find((f) => f.specialUse === "\\All");
  if (all) return [...plan, { path: all.path, archive: true }];
  for (const f of selectable) {
    if (f === inbox) continue;
    if (f.specialUse && SKIP_SPECIAL.has(f.specialUse)) continue;
    if (/^(trash|junk|spam|drafts|deleted( items| messages)?|bin)$/i.test(f.path.split(/[/.]/).pop() ?? "")) continue;
    plan.push({ path: f.path, archive: true });
  }
  return plan;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Classify a failure into the Worker's outcome + error code. */
export function classifyError(err: unknown): { outcome: "failed" | "retry"; code: string } {
  const e = err as { authenticationFailed?: boolean; code?: string; message?: string; name?: string } | null;
  const msg = (e?.message ?? "").toLowerCase();
  if (e?.authenticationFailed || /authenticat|invalid credentials|login failed|\[auth/.test(msg)) {
    return { outcome: "failed", code: "auth_failed" };
  }
  if (e?.name === "BlockedHostError") return { outcome: "failed", code: "host_blocked" };
  if (e?.code === "ENOTFOUND" || /no address for/.test(msg)) return { outcome: "failed", code: "host_not_found" };
  if (/certificate|self.signed|tls|ssl|starttls/.test(msg)) return { outcome: "retry", code: "tls_failed" };
  if (e?.code === "ETIMEDOUT" || e?.code === "ECONNREFUSED" || e?.code === "ECONNRESET" || /timeout|timed out/.test(msg)) {
    return { outcome: "retry", code: "connect_failed" };
  }
  return { outcome: "retry", code: "source_error" };
}

export async function runJob(job: ClaimedJob, source: SourceSession, api: ImportApi, opts: RunOptions): Promise<"done" | "stopped" | "limit"> {
  const sleep = opts.sleep ?? defaultSleep;
  const gap = opts.maxPerSecond > 0 ? Math.ceil(1000 / opts.maxPerSecond) : 0;
  const cursors = new Map(job.folders.map((f) => [f.folder, f]));
  const plan = planFolders(await source.listFolders(), job.scope);
  log.info("import_plan", { job: job.id, folders: plan.length });

  for (const folder of plan) {
    const { uidvalidity } = await source.open(folder.path);
    const saved = cursors.get(folder.path);
    const lastUid = saved && saved.uidvalidity === uidvalidity ? saved.lastUid : 0;
    const all = await source.searchUids(job.sinceDate);
    await api.progress({ jobId: job.id, worker: opts.worker, folder: folder.path, uidvalidity, folderTotal: all.length });
    const todo = all.filter((u) => u > lastUid);

    for (let i = 0; i < todo.length; i += opts.batchSize) {
      if (opts.signal?.aborted) return "stopped";
      const batch = todo.slice(i, i + opts.batchSize);
      const envs = (await source.envelopes(batch)).sort((a, b) => a.uid - b.uid);
      let large = 0;
      const candidates: SourceEnvelope[] = [];
      for (const e of envs) {
        if (e.size > opts.maxMessageBytes) large += 1;
        else candidates.push(e);
      }
      const ids = candidates.map((e) => e.messageId).filter((m): m is string => Boolean(m));
      const known = new Set(ids.length ? await api.known(job.id, opts.worker, ids) : []);
      let dup = 0;
      for (const e of candidates) {
        if (e.messageId && known.has(e.messageId)) {
          dup += 1;
          continue;
        }
        if (opts.signal?.aborted) return "stopped";
        const started = Date.now();
        const raw = await source.raw(e.uid);
        const result = await api.message(
          job.id,
          opts.worker,
          { folder: folder.path, uid: e.uid, flags: e.flags, internalDate: e.internalDate, archive: folder.archive },
          raw,
        );
        if (result === "limit") {
          await api.finish(job.id, opts.worker, "done", "limit_reached");
          return "limit";
        }
        const spent = Date.now() - started;
        if (gap > spent) await sleep(gap - spent);
      }
      // Skipped messages never hit the store call: move the cursor past them here.
      await api.progress({
        jobId: job.id,
        worker: opts.worker,
        folder: folder.path,
        lastUid: batch[batch.length - 1],
        ...(large ? { skippedLarge: large } : {}),
        ...(dup ? { skippedDuplicate: dup } : {}),
      });
    }
  }
  await api.finish(job.id, opts.worker, "done");
  return "done";
}
