/**
 * Client of the MailVault Temp API (apps/temp) for the landing card.
 *
 * One WebSocket does create + listen: the first frame is `hello` (address, expiry, the pool
 * domains, stored summaries), then `mail` frames arrive live. Creating needs a Turnstile token
 * and the landing's Origin (the temp worker's CORS allowlist); resuming uses the inbox token
 * as a `bearer.` subprotocol. A new inbox is sealed: the card makes an ECDH key pair, sends the
 * public half, keeps the private half in localStorage, and decrypts every summary and raw
 * message itself (tempSeal.ts). The server never holds a key that opens the mail.
 */
import { Opener, importInboxPrivate, newInboxKey, packPrivate, unpackPrivate, type SealedHead } from "../../lib/tempSeal";
import type { TempLang } from "./tempStrings";

const LIVE_TEMP_API = "https://mailvault-temp.netungnguyen.workers.dev";
const LIVE_TEMP_SITEKEY = "0x4AAAAAAHEykG1XqXKn26kI";

function isLoopback(host: string): boolean {
  const h = host.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1" || h.endsWith(".localhost");
}
function pageHost(): string {
  try {
    return typeof window === "undefined" ? "localhost" : window.location.hostname;
  } catch {
    return "localhost";
  }
}

/**
 * Temp API base. The e2e build points it at a loopback worker; a bundle like that must never
 * talk to loopback once it is served from a real host (prod incident 2026-12-28: CI shipped the
 * e2e build and every visitor's card tried ws://127.0.0.1:8790). Off loopback → live API.
 */
export function resolveTempApi(configured: string | undefined, host: string = pageHost()): string {
  const raw = String(configured ?? LIVE_TEMP_API).trim().replace(/\/$/, "") || LIVE_TEMP_API;
  if (isLoopback(host)) return raw;
  try {
    const u = new URL(raw);
    return isLoopback(u.hostname) || u.protocol !== "https:" ? LIVE_TEMP_API : raw;
  } catch {
    return LIVE_TEMP_API;
  }
}
/** Turnstile site key of the temp account; empty = local dev (sends the dev token) — loopback pages only. */
export function resolveTempSitekey(configured: string | undefined, host: string = pageHost()): string {
  const key = String(configured ?? LIVE_TEMP_SITEKEY).trim();
  return key || isLoopback(host) ? key : LIVE_TEMP_SITEKEY;
}

export const TEMP_API = resolveTempApi(import.meta.env.VITE_TEMP_API as string | undefined);
export function tempSitekey(): string {
  return resolveTempSitekey(import.meta.env.VITE_TEMP_SITEKEY as string | undefined);
}
const STORE_KEY = "mvt.card.v1";

export interface TempMsg {
  id: number;
  at: number;
  fromName: string | null;
  fromAddr: string | null;
  subject: string;
  preview: string;
  otp: string | null;
  links: { host: string; url: string }[];
  dkim: string | null;
  hidden: "bank" | "gov" | null;
  spoof: boolean;
  sealed: boolean;
  unreadable: boolean;
  /** raw bytes (decrypted for a sealed inbox) when the live frame carried them */
  raw?: Uint8Array;
}

export type TempView = "idle" | "boot" | "live" | "expired" | "busy" | "click";

export interface TempState {
  view: TempView;
  address: string | null;
  createdAt: number;
  expiresAt: number;
  domains: string[];
  messages: TempMsg[];
  sealed: boolean;
  conn: "connecting" | "live" | "down";
  error: string | null;
  lastAddress: string | null;
}

interface Wire {
  id: number;
  at: number;
  from: { name: string | null; addr: string | null };
  subject: string;
  preview: string;
  otp: { code: string } | null;
  links: { host: string; url: string }[];
  auth: { dkim: string | null };
  hidden: "bank" | "gov" | null;
  spoof: boolean;
  sealed?: string;
  raw?: string;
}

type Frame =
  | { t: "hello"; address: string; token?: string; createdAt: number; expiresAt: number; domains: string[]; messages: Wire[]; sealed?: boolean }
  | { t: "mail"; m: Wire }
  | { t: "extended"; expiresAt: number }
  | { t: "expired" }
  | { t: "error"; code: string; resetAt?: number };

export function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

interface Saved {
  token: string;
  key: string | null;
  address: string;
}

function readSaved(): Saved | null {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) || "null") as Saved | null;
    return s && typeof s.token === "string" && s.token.startsWith("mvt1.") ? s : null;
  } catch {
    return null;
  }
}
function writeSaved(s: Saved | null): void {
  try {
    if (s) localStorage.setItem(STORE_KEY, JSON.stringify(s));
    else localStorage.removeItem(STORE_KEY);
  } catch {
    /* private mode: the inbox lives for this tab only */
  }
}

/** QR hand-off: `#/?temp=<token>&k=<private key>` (a fragment, so it never reaches a server). */
export function takeHandoff(): boolean {
  const h = window.location.hash;
  const m = /[?&]temp=(mvt1\.[A-Za-z0-9_\-.]+)/.exec(h);
  if (!m) return false;
  const k = /[?&]k=([A-Za-z0-9_\-.]+)/.exec(h);
  writeSaved({ token: m[1]!, key: k ? k[1]! : null, address: "" });
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  return true;
}

let tsScript: Promise<void> | null = null;
async function turnstileToken(host: HTMLElement | null): Promise<string> {
  const sitekey = tempSitekey();
  if (!sitekey) return "dev";
  tsScript ??= new Promise<void>((res, rej) => {
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true;
    s.onload = () => res();
    s.onerror = () => {
      tsScript = null;
      rej(new Error("turnstile_load"));
    };
    document.head.appendChild(s);
  });
  await tsScript;
  const box = host ?? document.body;
  box.innerHTML = "";
  const ts = (window as unknown as { turnstile: { render: (el: HTMLElement, o: Record<string, unknown>) => void } }).turnstile;
  return new Promise<string>((res, rej) => {
    ts.render(box, { sitekey, action: "temp_create", appearance: "interaction-only", callback: res, "error-callback": () => rej(new Error("turnstile")) });
  });
}

export class TempClient {
  state: TempState = { view: "idle", address: null, createdAt: 0, expiresAt: 0, domains: [], messages: [], sealed: false, conn: "connecting", error: null, lastAddress: null };
  private listeners = new Set<() => void>();
  private ws: WebSocket | null = null;
  private token: string | null = null;
  private keyPacked: string | null = null;
  private opener: Opener | null = null;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ping: ReturnType<typeof setInterval> | undefined;
  tsHost: HTMLElement | null = null;

  constructor(private lang: TempLang) {}

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getState = (): TempState => this.state;

  private set(p: Partial<TempState>): void {
    this.state = { ...this.state, ...p };
    for (const fn of this.listeners) fn();
  }

  /** Start: resume a saved inbox, else create one (only once the card is on screen). */
  start(): void {
    if (this.state.view !== "idle") return;
    const saved = readSaved();
    if (saved) {
      this.token = saved.token;
      this.keyPacked = saved.key;
      this.set({ view: "boot" });
      void this.connect(false);
    } else {
      this.set({ view: "boot" });
      void this.connect(true, { auto: true });
    }
  }

  stop(): void {
    clearTimeout(this.timer);
    clearInterval(this.ping);
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close(1000);
      this.ws = null;
    }
  }

  get handoffUrl(): string | null {
    if (!this.token) return null;
    return `${window.location.origin}/#/?temp=${this.token}${this.keyPacked ? `&k=${this.keyPacked}` : ""}`;
  }

  private wsUrl(params: Record<string, string>): string {
    const u = new URL("/api/v1/inbox/connect", TEMP_API);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    u.searchParams.set("lang", this.lang === "ja" ? "ja" : this.lang);
    for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
    return u.toString();
  }

  async connect(create: boolean, o: { domain?: string; auto?: boolean } = {}): Promise<void> {
    clearTimeout(this.timer);
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close(1000);
    }
    this.set({ conn: "connecting", error: null });
    let socket: WebSocket;
    try {
      if (!create && this.token) {
        socket = new WebSocket(this.wsUrl({}), ["mvtemp.v1", `bearer.${this.token}`]);
      } else {
        const [cf, key] = await Promise.all([turnstileToken(this.tsHost), crypto?.subtle ? newInboxKey().catch(() => null) : Promise.resolve(null)]);
        const replace = this.token;
        this.pendingKey = key;
        socket = new WebSocket(
          this.wsUrl({ cf, ttl: "600", domain: o.domain ?? "", seal: key ? b64url(key.publicRaw) : "", auto: o.auto ? "1" : "" }),
          replace ? ["mvtemp.v1", `replace.${replace}`] : ["mvtemp.v1"],
        );
      }
    } catch {
      this.set({ view: this.state.address ? this.state.view : "click", error: "turnstile_failed", conn: "down" });
      return;
    }
    this.ws = socket;
    socket.onmessage = (e) => {
      if (e.data === "pong") return;
      try {
        void this.onFrame(JSON.parse(String(e.data)) as Frame);
      } catch {
        /* junk */
      }
    };
    socket.onopen = () => {
      clearInterval(this.ping);
      this.ping = setInterval(() => socket.readyState === WebSocket.OPEN && socket.send("ping"), 45_000);
    };
    socket.onclose = (e) => this.onClose(e.code);
  }

  private pendingKey: Awaited<ReturnType<typeof newInboxKey>> | null = null;

  private async onFrame(f: Frame): Promise<void> {
    if (f.t === "hello") {
      this.failures = 0;
      if (f.token) {
        // a fresh inbox: adopt the key made for it
        this.token = f.token;
        this.keyPacked = f.sealed && this.pendingKey ? packPrivate(this.pendingKey.privateJwk) : null;
        this.pendingKey = null;
      }
      writeSaved({ token: this.token!, key: this.keyPacked, address: f.address });
      this.opener = null;
      if (f.sealed && this.keyPacked) {
        const jwk = unpackPrivate(this.keyPacked);
        if (jwk) this.opener = new Opener(await importInboxPrivate(jwk), f.address);
      }
      const same = this.state.address === f.address;
      const messages = await Promise.all(f.messages.map((m) => this.toMsg(m)));
      this.set({
        view: "live",
        address: f.address,
        createdAt: f.createdAt,
        expiresAt: f.expiresAt,
        domains: f.domains,
        sealed: !!f.sealed,
        conn: "live",
        messages: same ? mergeRaw(messages, this.state.messages) : messages,
      });
    } else if (f.t === "mail") {
      const m = await this.toMsg(f.m);
      if (!this.state.messages.some((x) => x.id === m.id)) this.set({ messages: [m, ...this.state.messages] });
    } else if (f.t === "extended") {
      this.set({ expiresAt: f.expiresAt });
    } else if (f.t === "expired") {
      this.expire();
    } else if (f.t === "error") {
      this.onError(f.code);
    }
  }

  private async toMsg(w: Wire): Promise<TempMsg> {
    const m: TempMsg = {
      id: w.id,
      at: w.at,
      fromName: w.from.name,
      fromAddr: w.from.addr,
      subject: w.subject,
      preview: w.preview,
      otp: w.otp?.code ?? null,
      links: w.links,
      dkim: w.auth.dkim,
      hidden: w.hidden,
      spoof: w.spoof,
      sealed: !!w.sealed,
      unreadable: false,
    };
    if (w.sealed) {
      try {
        if (!this.opener) throw new Error("no key");
        const h = await this.opener.openJson<SealedHead>("head", b64ToBytes(w.sealed));
        Object.assign(m, { fromName: h.fromName, fromAddr: h.fromAddr, subject: h.subject, preview: h.preview, otp: h.otp?.code ?? null, links: h.links });
        if (w.raw) m.raw = await this.opener.open("raw", b64ToBytes(w.raw));
      } catch {
        m.unreadable = true;
      }
    } else if (w.raw) {
      m.raw = b64ToBytes(w.raw);
    }
    return m;
  }

  /** Raw bytes for the reader (decrypted when sealed). */
  async raw(m: TempMsg): Promise<Uint8Array> {
    if (m.raw) return m.raw;
    const r = await fetch(`${TEMP_API}/api/v1/inbox/messages/${m.id}/raw`, { headers: { authorization: `Bearer ${this.token}` } });
    if (r.status === 410) {
      this.expire();
      throw new Error("expired");
    }
    if (!r.ok) throw new Error("raw");
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (r.headers.get("x-mvt-sealed") === "1") {
      if (!this.opener) throw new Error("no key");
      return this.opener.open("raw", bytes);
    }
    return bytes;
  }

  private onError(code: string): void {
    if (code === "busy") this.set({ view: this.state.address ? this.state.view : "busy" });
    else if (code === "click_to_create") this.set({ view: "click" });
    else if (code === "inbox_expired") this.expire();
    else if (code === "unauthorized") {
      writeSaved(null);
      this.token = null;
      void this.connect(true, { auto: true });
    } else this.set({ error: code, view: this.state.address ? this.state.view : "click" });
  }

  private onClose(code: number): void {
    clearInterval(this.ping);
    if (code === 4410 || code === 4409) {
      if (this.state.view !== "expired") this.expire();
      return;
    }
    if ([4503, 4403, 4429, 4401, 4428].includes(code)) return;
    if (this.state.view !== "live" && this.state.view !== "boot") return;
    this.failures++;
    this.set({ conn: "down" });
    const delay = Math.min(15_000, 1000 * 2 ** Math.min(this.failures, 4));
    this.timer = setTimeout(() => void this.connect(!this.token, { auto: true }), delay);
  }

  expire(): void {
    writeSaved(null);
    this.stop();
    this.token = null;
    this.keyPacked = null;
    this.opener = null;
    this.set({ view: "expired", lastAddress: this.state.address, messages: [], address: null });
  }

  /** New address (optionally on a chosen pool domain); the old inbox is purged server-side. */
  renew(domain?: string): void {
    this.set({ view: this.state.view === "live" ? "live" : "boot" });
    void this.connect(true, { domain });
  }

  private api(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${TEMP_API}${path}`, {
      ...init,
      headers: { "content-type": "application/json", "x-mv-lang": this.lang, ...(this.token ? { authorization: `Bearer ${this.token}` } : {}), ...(init.headers ?? {}) },
    });
  }

  /** MailVault sign-up path carrying the signed claim ticket (same origin: the landing). */
  async claimPath(why: "keep" | "blocked"): Promise<string> {
    const fallback = `/register?src=temp&w=${why}`;
    if (!this.token) return fallback;
    try {
      const r = await this.api(`/api/v1/claim?w=${why}`, { method: "POST", body: "{}" });
      if (r.ok) return ((await r.json()) as { path?: string }).path ?? fallback;
    } catch {
      /* fallback */
    }
    return fallback;
  }

  async acceptance(q: string): Promise<{ q: string | null; sites: Acceptance[] }> {
    const r = await this.api(`/api/v1/acceptance?q=${encodeURIComponent(q)}`);
    if (!r.ok) return { q: null, sites: [] };
    return (await r.json()) as { q: string | null; sites: Acceptance[] };
  }

  async reportRejected(site: string): Promise<void> {
    if (!site.trim()) return;
    await this.api("/api/v1/rejected", { method: "POST", body: JSON.stringify({ site }) }).catch(() => undefined);
  }
}

export interface Acceptance {
  site: string;
  recommend: string | null;
  domains: { domain: string; inboxes: number; mails: number; rejected: number; recency: "6h" | "24h" | "7d" | null }[];
}

function mergeRaw(next: TempMsg[], prev: TempMsg[]): TempMsg[] {
  const raw = new Map(prev.filter((m) => m.raw).map((m) => [m.id, m.raw!]));
  return next.map((m) => (m.raw || !raw.has(m.id) ? m : { ...m, raw: raw.get(m.id) }));
}
