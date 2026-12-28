/**
 * The importer's poll loop: every GW_IMPORT_POLL_MS, while fewer than GW_IMPORT_CONCURRENCY
 * jobs run in this process, ask the Worker for one more. Off unless GW_IMPORT=on.
 *
 * Each job holds a Worker-side lease that every call renews; when this process stops, the
 * lease simply expires and the job is claimable again, resuming from its folder cursors.
 */
import { log } from "../log.js";
import { StopJob, classifyError, runJob, type ClaimedJob, type ImportApi, type SourceSession } from "./runner.js";

export interface ImporterDeps {
  claim(worker: string, maxConcurrent: number): Promise<ClaimedJob | null>;
  api: ImportApi;
  open(job: ClaimedJob): Promise<SourceSession>;
  worker: string;
  concurrency: number;
  pollMs: number;
  maxPerSecond: number;
  maxMessageBytes: number;
}

export class Importer {
  private timer: NodeJS.Timeout | null = null;
  private readonly running = new Map<string, AbortController>();
  private ticking = false;
  lastClaimAt: string | null = null;
  lastError: string | null = null;
  completed = 0;

  constructor(private readonly deps: ImporterDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.deps.pollMs);
    this.timer.unref();
    void this.tick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const c of this.running.values()) c.abort();
  }

  stats() {
    return { running: [...this.running.keys()], completed: this.completed, lastClaimAt: this.lastClaimAt, lastError: this.lastError };
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      while (this.running.size < this.deps.concurrency) {
        const job = await this.deps.claim(this.deps.worker, this.deps.concurrency);
        this.lastClaimAt = new Date().toISOString();
        if (!job) break;
        const ctrl = new AbortController();
        this.running.set(job.id, ctrl);
        void this.execute(job, ctrl).finally(() => this.running.delete(job.id));
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      log.warn("import_claim_failed", { error: this.lastError });
    } finally {
      this.ticking = false;
    }
  }

  /** Run one job; never throws. Exposed for tests. */
  async execute(job: ClaimedJob, ctrl: AbortController = new AbortController()): Promise<string> {
    const { api, worker } = this.deps;
    log.info("import_job_start", { job: job.id, host: job.host, scope: job.scope });
    let source: SourceSession | null = null;
    try {
      source = await this.deps.open(job);
      const r = await runJob(job, source, api, {
        worker,
        maxPerSecond: this.deps.maxPerSecond,
        maxMessageBytes: this.deps.maxMessageBytes,
        batchSize: 50,
        signal: ctrl.signal,
      });
      this.completed += r === "done" || r === "limit" ? 1 : 0;
      log.info("import_job_end", { job: job.id, result: r });
      return r;
    } catch (err) {
      if (err instanceof StopJob) {
        log.info("import_job_stopped", { job: job.id, status: err.status });
        return "stopped";
      }
      const { outcome, code } = classifyError(err);
      // Never log the error text verbatim: some servers echo the username back.
      log.warn("import_job_error", { job: job.id, code, outcome });
      try {
        await api.finish(job.id, worker, outcome, code, code === "source_error" ? undefined : code);
      } catch (finishErr) {
        if (!(finishErr instanceof StopJob)) log.warn("import_finish_failed", { job: job.id });
      }
      return code;
    } finally {
      // The plaintext password leaves memory with the job object; drop our reference early.
      (job as { password: string }).password = "";
      await source?.close().catch(() => undefined);
    }
  }
}
