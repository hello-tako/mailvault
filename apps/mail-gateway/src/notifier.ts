/**
 * Watches the Worker for changes so IDLE can push: a WebSocket to /gw/v1/live (the owner's
 * MailboxHub broadcasts "new-mail" the moment a message is committed) plus a cheap poll of
 * /gw/v1/changes every GW_POLL_INTERVAL_MS, which also catches flag and move changes made in the
 * web app (those do not go through the hub). Emits "change" with the new global sequence.
 */
import { EventEmitter } from "node:events";
import type { WorkerApi } from "./api.js";
import { log } from "./log.js";

export class ChangeWatcher extends EventEmitter {
  seq = -1;
  lastOkAt = 0;
  lastError: string | null = null;
  wsConnected = false;
  private timer: NodeJS.Timeout | null = null;
  private ws: WebSocket | null = null;
  private wsBackoff = 1000;
  private stopped = false;

  constructor(
    private readonly api: WorkerApi,
    private readonly intervalMs: number,
  ) {
    super();
    this.setMaxListeners(0);
  }

  start(): void {
    this.stopped = false;
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.intervalMs);
    this.timer.unref();
    this.connectWs();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    try {
      this.ws?.close();
    } catch {
      /* closing */
    }
  }

  async poll(): Promise<void> {
    try {
      const seq = await this.api.changes();
      this.lastOkAt = Date.now();
      this.lastError = null;
      if (seq !== this.seq) {
        const first = this.seq === -1;
        this.seq = seq;
        if (!first) this.emit("change", seq);
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  private connectWs(): void {
    if (this.stopped || typeof WebSocket === "undefined") return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.api.liveUrl());
    } catch (err) {
      log.warn("live_ws_create_failed", { error: err instanceof Error ? err.message : String(err) });
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    let ping: NodeJS.Timeout | null = null;
    ws.addEventListener("open", () => {
      this.wsConnected = true;
      this.wsBackoff = 1000;
      log.info("live_ws_connected");
      ping = setInterval(() => {
        try {
          ws.send('{"type":"ping"}');
        } catch {
          /* reconnect handles it */
        }
      }, 30_000);
      ping.unref();
    });
    ws.addEventListener("message", (ev) => {
      const text = typeof ev.data === "string" ? ev.data : "";
      if (text.includes("new-mail") || text.includes("send-failed")) void this.poll();
    });
    const onDown = () => {
      if (ping) clearInterval(ping);
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.wsConnected) log.warn("live_ws_closed");
      this.wsConnected = false;
      this.scheduleReconnect();
    };
    ws.addEventListener("close", onDown);
    ws.addEventListener("error", onDown);
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = this.wsBackoff;
    this.wsBackoff = Math.min(this.wsBackoff * 2, 60_000);
    setTimeout(() => this.connectWs(), delay).unref();
  }
}
