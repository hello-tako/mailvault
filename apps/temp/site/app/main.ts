/**
 * MailVault Temp app island. One WebSocket does create + listen (DESIGN.md §6): the page
 * is a free static asset, the first worker request is the WS connect.
 * Views: live (t1, t3 when < 2 min), reading (t2), expired (t4), busy (t5), click (AMBER).
 */
import type { Hello, Mode, ServerFrame, Summary } from "../../src/inbox/protocol";
import { IC, b64ToBytes, copyText, esc, fmt, fmtHtml, groupCode, hhmm, mmss, pow, registrable, toast } from "./util";

type Strings = Record<string, Record<string, string | string[]>>;
interface Cfg {
  lang: "vi" | "en" | "ja";
  ttl: number;
  sitekey: string;
  mailvault: string;
  home: string;
  paths: Record<string, string>;
  hints: Record<string, { text: string; go: string }>;
  t: Strings;
}

const cfgEl = document.getElementById("mvt-config");
const cfg = JSON.parse(cfgEl?.textContent || "{}") as Cfg;
const t = (ns: string, k: string): string => String(cfg.t?.[ns]?.[k] ?? k);
const tl = (ns: string, k: string): string[] => (cfg.t?.[ns]?.[k] as string[]) ?? [];
const TOKEN_KEY = "mvt.token";
const LAST_KEY = "mvt.last";
const WL_KEY = "mvt.wl";
const HOT_SEC = 120;

type View = "boot" | "live" | "reading" | "expired" | "busy" | "click";
interface State {
  view: View;
  token: string | null;
  address: string | null;
  createdAt: number;
  expiresAt: number;
  hardCapAt: number;
  mode: Mode;
  domains: string[];
  messages: Summary[];
  extendsLeft: number;
  raw: Map<number, string>;
  selected: number | null;
  conn: "connecting" | "live" | "polling" | "down";
  copied: Set<number>;
  fresh: Set<number>;
  ttl: number;
  busy: { resetAt: number; ratio: number | null };
  last: { address: string; n: number; at: number } | null;
  showImages: boolean;
  qr: boolean;
  wlDone: string | null;
}

const S: State = {
  view: "boot",
  token: null,
  address: null,
  createdAt: 0,
  expiresAt: 0,
  hardCapAt: 0,
  mode: "GREEN",
  domains: [],
  messages: [],
  extendsLeft: 0,
  raw: new Map(),
  selected: null,
  conn: "connecting",
  copied: new Set(),
  fresh: new Set(),
  ttl: cfg.ttl || 600,
  busy: { resetAt: 0, ratio: null },
  last: null,
  showImages: false,
  qr: false,
  wlDone: null,
};

const app = document.getElementById("app")!;
const seo = document.getElementById("seo");
let ws: WebSocket | null = null;
let gotHello = false;
let failures = 0;
let reconnectTimer: number | undefined;
let pingTimer: number | undefined;
let pollTimer: number | undefined;
let pollDelay = 15_000;
let etag: string | null = null;
const events: [string, string][] = [];

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
function saveToken(tok: string | null): void {
  S.token = tok;
  if (tok) storage()?.setItem(TOKEN_KEY, tok);
  else storage()?.removeItem(TOKEN_KEY);
}

function ev(n: string, w = ""): void {
  events.push([n, w]);
}
window.setInterval(() => {
  if (events.length && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "ev", e: events.splice(0, 10) }));
}, 10_000);

// ------------------------------------------------------------------------- connection

function wsUrl(params: Record<string, string | number | undefined>): string {
  const u = new URL("/api/v1/inbox/connect", location.href);
  u.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  u.searchParams.set("lang", cfg.lang);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.searchParams.set(k, String(v));
  return u.toString();
}

let tsLoaded: Promise<void> | null = null;
async function turnstileToken(): Promise<string> {
  if (!cfg.sitekey) return "dev";
  tsLoaded ??= new Promise<void>((res, rej) => {
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true;
    s.onload = () => res();
    s.onerror = () => rej(new Error("turnstile_load"));
    document.head.appendChild(s);
  });
  await tsLoaded;
  let box = document.getElementById("ts-box");
  if (!box) {
    box = document.createElement("div");
    box.id = "ts-box";
    box.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:60";
    document.body.appendChild(box);
  }
  box.innerHTML = "";
  const turnstile = (window as unknown as { turnstile: { render: (el: HTMLElement, o: Record<string, unknown>) => void } }).turnstile;
  return new Promise<string>((res, rej) => {
    turnstile.render(box!, { sitekey: cfg.sitekey, action: "create", appearance: "interaction-only", callback: res, "error-callback": () => rej(new Error("turnstile")) });
  });
}

interface ConnectOpts {
  create?: boolean;
  replace?: string | null;
  domain?: string;
  ttl?: number;
  auto?: boolean;
}

async function connect(o: ConnectOpts = {}): Promise<void> {
  clearTimeout(reconnectTimer);
  stopPolling();
  if (ws) {
    ws.onclose = null;
    ws.close(1000);
  }
  gotHello = false;
  S.conn = "connecting";
  let socket: WebSocket;
  try {
    if (S.token && !o.create) {
      socket = new WebSocket(wsUrl({}), ["mvtemp.v1", `bearer.${S.token}`]);
    } else {
      const cf = await turnstileToken();
      // the old token rides in a subprotocol, never in the URL (it would reach request logs)
      socket = new WebSocket(wsUrl({ cf, ttl: o.ttl ?? S.ttl, domain: o.domain, auto: o.auto ? 1 : undefined }), o.replace ? ["mvtemp.v1", `replace.${o.replace}`] : ["mvtemp.v1"]);
    }
  } catch {
    showError("turnstile_failed");
    S.view = "click";
    render();
    return;
  }
  ws = socket;
  socket.onmessage = (e) => {
    if (e.data === "pong") return;
    let f: ServerFrame;
    try {
      f = JSON.parse(String(e.data)) as ServerFrame;
    } catch {
      return;
    }
    onFrame(f);
  };
  socket.onclose = (e) => onClose(e.code);
  socket.onopen = () => {
    clearInterval(pingTimer);
    pingTimer = window.setInterval(() => socket.readyState === WebSocket.OPEN && socket.send("ping"), 45_000);
  };
}

function onFrame(f: ServerFrame): void {
  switch (f.t) {
    case "hello":
      onHello(f);
      break;
    case "mail":
      onMail(f.m);
      break;
    case "extended":
      S.expiresAt = f.expiresAt;
      render();
      break;
    case "expired":
      onExpired();
      break;
    case "mode":
      S.mode = f.mode;
      break;
    case "error":
      onError(f.code, f.resetAt);
      break;
  }
}

function onHello(h: Hello): void {
  gotHello = true;
  failures = 0;
  if (h.token) saveToken(h.token);
  const sameInbox = S.address === h.address;
  S.address = h.address;
  S.createdAt = h.createdAt;
  S.expiresAt = h.expiresAt;
  S.hardCapAt = h.hardCapAt;
  S.mode = h.mode;
  S.domains = h.domains;
  S.extendsLeft = h.extendsLeft;
  S.ttl = Math.round((h.expiresAt - h.createdAt) / 60_000) >= 60 ? 3600 : S.ttl;
  if (!sameInbox) {
    S.raw.clear();
    S.copied.clear();
    S.fresh.clear();
    S.selected = null;
  }
  S.messages = h.messages;
  S.conn = "live";
  storage()?.setItem(LAST_KEY, JSON.stringify({ address: h.address, at: h.expiresAt }));
  if (S.view !== "reading") S.view = "live";
  render();
}

function onMail(m: Summary): void {
  if (m.raw) S.raw.set(m.id, m.raw);
  if (!S.messages.some((x) => x.id === m.id)) S.messages.unshift({ ...m, raw: undefined });
  S.fresh.add(m.id);
  if (S.messages.length === 1) ev("first_mail");
  toast(fmt(t("app", "newMail"), { from: m.hidden ? m.from.name || "" : m.from.name || m.from.addr || "?" }));
  document.title = document.title.replace(/^\(\d+\) /, "");
  if (document.hidden) document.title = `(${S.fresh.size}) ${document.title}`;
  render();
}

function onExpired(): void {
  S.last = { address: S.address || "", n: S.messages.length, at: S.expiresAt || Date.now() };
  saveToken(null);
  storage()?.removeItem(LAST_KEY);
  S.messages = [];
  S.raw.clear();
  S.view = "expired";
  ev("expired_seen");
  if (ws) {
    ws.onclose = null;
    ws.close(1000);
  }
  render();
}

function onError(code: string, resetAt?: number): void {
  if (code === "busy") {
    S.busy.resetAt = resetAt || nextReset();
    S.view = S.token && S.address ? S.view : "busy";
    if (S.view === "busy")
      void loadStatus().then((st) => {
        if (st) S.mode = st.mode;
        if (S.view === "busy") render();
      });
  } else if (code === "click_to_create") {
    S.view = "click";
  } else if (code === "inbox_expired") {
    const last = parseLast();
    S.last = last ? { address: last.address, n: 0, at: last.at } : null;
    saveToken(null);
    S.view = "expired";
  } else if (code === "unauthorized") {
    saveToken(null);
    void connect({ create: true, auto: true });
    return;
  } else {
    showError(code);
    if (!S.address) S.view = "click";
  }
  render();
}

function parseLast(): { address: string; at: number } | null {
  try {
    return JSON.parse(storage()?.getItem(LAST_KEY) || "null") as { address: string; at: number } | null;
  } catch {
    return null;
  }
}

async function onClose(code: number): Promise<void> {
  clearInterval(pingTimer);
  // 4410 expired / 4409 purged because the address was replaced (maybe in another tab):
  // the inbox is gone either way. Normally the `expired` / error frame already switched the
  // view; if that frame was lost, switch now rather than sit on a dead socket.
  if (code === 4410 || code === 4409) {
    if (S.view !== "expired") onExpired();
    return;
  }
  if ([4503, 4403, 4429, 4401, 4428].includes(code)) return; // error frame already handled
  if (S.view === "expired" || S.view === "busy" || S.view === "click") return;
  if (!gotHello) {
    failures++;
    // A failed handshake hides the status; a real quota 429 returns non-JSON.
    const st = await loadStatus();
    if (!st || st.mode === "RED" || st.mode === "BLACK") {
      if (!S.address) {
        S.view = "busy";
        render();
        return;
      }
    }
  }
  S.conn = "down";
  renderConn();
  if (failures >= 2 && S.token && S.mode === "GREEN") {
    startPolling();
    return;
  }
  const delay = Math.min(10_000, 1000 * 2 ** Math.min(failures, 4));
  reconnectTimer = window.setTimeout(() => void connect(S.token ? {} : { create: true, auto: true }), delay);
}

async function loadStatus(): Promise<{ mode: Mode; resetAt: number; ratio: number | null } | null> {
  try {
    const r = await fetch("/api/v1/status", { headers: { accept: "application/json" } });
    if (!r.ok || !(r.headers.get("content-type") || "").includes("json")) return null;
    const j = (await r.json()) as { mode: Mode; resetAt: number; ratio: number | null };
    S.busy = { resetAt: j.resetAt, ratio: j.ratio };
    return j;
  } catch {
    return null;
  }
}

function nextReset(): number {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

// Polling fallback: only after WS failed twice, ETag + 304, paused while hidden.
function startPolling(): void {
  S.conn = "polling";
  renderConn();
  const tick = async () => {
    if (document.hidden || !S.token) {
      pollTimer = window.setTimeout(tick, pollDelay);
      return;
    }
    try {
      const r = await fetch("/api/v1/inbox", { headers: { authorization: `Bearer ${S.token}`, ...(etag ? { "if-none-match": etag } : {}) } });
      if (r.status === 410) return onExpired();
      if (r.status === 200) {
        etag = r.headers.get("etag");
        const j = (await r.json()) as { messages: Summary[]; expiresAt: number; extendsLeft: number };
        const known = new Set(S.messages.map((m) => m.id));
        for (const m of j.messages.reverse()) if (!known.has(m.id)) onMail(m);
        S.expiresAt = j.expiresAt;
        S.extendsLeft = j.extendsLeft;
        pollDelay = 15_000;
      } else pollDelay = Math.min(60_000, pollDelay * 2);
    } catch {
      pollDelay = Math.min(60_000, pollDelay * 2);
    }
    pollTimer = window.setTimeout(tick, pollDelay);
  };
  pollTimer = window.setTimeout(tick, pollDelay);
}
function stopPolling(): void {
  clearTimeout(pollTimer);
}

function showError(code: string): void {
  toast(t("errors", code) !== code ? t("errors", code) : t("errors", "generic"));
}

async function apiCall(path: string, method = "POST", body?: unknown): Promise<Response> {
  return fetch(path, {
    method,
    headers: { "content-type": "application/json", "x-mv-lang": cfg.lang, ...(S.token ? { authorization: `Bearer ${S.token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// --------------------------------------------------------------------------- rendering

const remaining = () => Math.max(0, (S.expiresAt - Date.now()) / 1000);
const hot = () => S.view === "live" && S.address !== null && remaining() <= HOT_SEC && remaining() > 0;
const av = (m: Summary) => esc(((m.from.name || m.from.addr || "?").trim()[0] || "?").toUpperCase());

function addrCard(dead = false): string {
  const [local, domain] = (S.address || "…@…").split("@");
  const opts = (S.domains.length ? S.domains : [domain!]).map((d) => `<option value="${esc(d)}"${d === domain ? " selected" : ""}>${esc(d)}</option>`).join("");
  const total = Math.max(1, (S.expiresAt - S.createdAt) / 1000);
  const pct = Math.round((remaining() / total) * 100);
  const h = hot();
  return `<div class="card addr${dead ? " dead" : ""}" id="addr">
<div class="ahead"><span class="label">${esc(t("app", "yourAddress"))}</span>${dead ? "" : `<span class="live hide-m" data-conn>${connLabel()}</span>`}<span class="sp"></span>
${dead ? "" : `<span class="cd${h ? " hot" : ""}" data-cd-chip>${IC.clock} ${esc(t("app", "left"))} <span data-cd>${mmss(remaining())}</span></span>`}</div>
<div class="addr-line"><span class="a"><span class="loc" data-testid="address">${esc(local)}</span>@<label class="sr" for="dom">domain</label><select id="dom" data-act="domain"${dead ? " disabled" : ""}>${opts}</select></span>
<button class="btn pri cp" data-act="copy-addr"${dead ? " disabled" : ""}>${IC.copy} ${esc(t("app", "copy"))}</button></div>
${
  dead
    ? `<div class="prog"><div class="bar"><i style="width:0"></i></div></div>`
    : `<div class="acts"><button class="btn sm" data-act="change">${IC.refresh} ${esc(t("app", "change"))}</button><button class="btn sm hide-m" data-act="qr" aria-expanded="${S.qr}">${IC.qr} ${esc(t("app", "qr"))}</button><button class="btn sm ghost" data-act="delete">${IC.x} ${esc(t("app", "delete"))}</button><span class="sp"></span>
<div class="seg" role="group" aria-label="TTL"><button data-act="ttl" data-ttl="600" aria-pressed="${S.ttl === 600}">${esc(t("app", "ttl10"))}</button><button data-act="ttl" data-ttl="3600" aria-pressed="${S.ttl === 3600}"${S.mode !== "GREEN" ? " disabled" : ""}>${esc(t("app", "ttl60"))}</button></div></div>
<div class="prog"><div class="bar${h ? " hot" : ""}"><i data-bar style="width:${pct}%"></i></div><span>${esc(fmt(t("app", "autoDeleteAt"), { t: hhmm(S.expiresAt) }))}</span></div>
${S.qr ? `<div class="qrpop" id="qrpop"><div data-qr></div>${esc(t("app", "qrHint"))}</div>` : ""}`
}
</div>`;
}

function connLabel(): string {
  const label = S.conn === "live" ? t("app", "live") : S.conn === "polling" ? t("app", "polling") : t("app", "reconnecting");
  return `<span class="dot${S.conn === "live" ? "" : " off"}"></span>${esc(label)}`;
}

function otpChip(m: Summary): string {
  if (!m.otp) return "";
  const done = S.copied.has(m.id);
  return `<button class="otp${done ? " done" : ""}" data-act="copy-otp" data-id="${m.id}" data-code="${esc(m.otp.code)}" aria-label="${esc(t("app", "tapToCopy"))} ${esc(m.otp.code)}">${esc(groupCode(m.otp.code))} <small>${done ? "✓ " + esc(t("app", "copied")) : esc(t("app", "tap"))}</small></button>`;
}

function row(m: Summary, compact = false): string {
  if (m.hidden) {
    return `<div class="mrow hidden-row"><div class="av">${IC.lock}</div><div class="who"><b>${esc(m.from.name || "")}</b><span class="sp"></span><time>${hhmm(m.at)}</time></div><div class="subj">${esc(t("app", "hiddenSubj"))}</div><div class="pv">${esc(t("app", "hiddenPv"))}</div></div>`;
  }
  const auth = m.spoof ? `<span class="chip warn">⚠ ${esc(t("app", "spoof"))}</span>` : m.auth.dkim === "pass" ? `<span class="chip ok hide-m">✓ DKIM</span>` : "";
  const end = compact ? "" : `<div class="end">${otpChip(m) || (m.links[0] ? `<span class="btn sm" aria-hidden="true">${IC.ext} ${esc(t("app", "link"))}</span>` : "")}</div>`;
  const cls = ["mrow", S.fresh.has(m.id) ? "new" : "", S.selected === m.id ? "sel" : ""].join(" ");
  return `<div class="${cls}" data-act="open" data-id="${m.id}" role="button" tabindex="0"><div class="av">${av(m)}</div>
<div class="who"><b>${esc(m.from.name || m.from.addr || "?")}</b>${compact ? "" : auth}<span class="sp"></span><time>${hhmm(m.at)}</time></div>
<div class="subj">${esc(m.subject || "—")}</div><div class="pv">${esc(compact && m.otp ? `${t("reader", "code")}: ${groupCode(m.otp.code)}` : m.preview)}</div>${end}</div>`;
}

function inboxPanel(): string {
  const rows = S.messages.map((m) => row(m)).join("");
  const wait = `<div class="wait"><span class="dot${S.conn === "live" ? "" : " off"}"></span>${esc(t("app", "waiting"))}</div>`;
  return `<div class="card panel"><div class="panel-h"><h2>${esc(t("app", "inbox"))}</h2><span class="chip" data-testid="count">${esc(fmt(t("app", "nMsgs"), { n: S.messages.length }))}</span><span class="sp"></span>${
    hot() ? `<span class="chip warn">${esc(t("expiring", "willDelete"))}</span>` : `<span class="live hide-m" data-conn>${connLabel()}</span>`
  }</div>${rows}${hot() ? "" : wait}</div>`;
}

function newestOtp(): string {
  const m = S.messages.find((x) => x.otp && !x.hidden);
  if (!m) return `<div class="card big-otp"><span class="label">${esc(t("app", "newest"))}</span><p class="muted" style="margin-top:8px;font-size:13px">${esc(t("app", "noCode"))}</p></div>`;
  return `<div class="card big-otp"><div class="row"><span class="label">${esc(t("app", "newest"))}</span><span class="sp"></span>${m.auth.dkim === "pass" && !m.spoof ? `<span class="chip ok">✓ ${esc(t("app", "verified"))}</span>` : ""}</div>
<span class="code" data-testid="big-otp">${esc(groupCode(m.otp!.code))}</span><div class="row"><button class="btn pri" style="flex:1" data-act="copy-otp" data-id="${m.id}" data-code="${esc(m.otp!.code)}">${IC.copy} ${esc(t("app", "tapToCopy"))}</button><span class="btn ghost" aria-hidden="true">${esc(m.from.name || "")} · ${hhmm(m.at)}</span></div></div>`;
}

function upsell(where: string): string {
  return `<div class="card upsell"><span class="chip">${esc(t("app", "upsellChip"))}</span><h3>${esc(t("app", "upsellH"))}</h3><p>${esc(t("app", "upsellP"))}</p><button class="btn ink" data-act="claim" data-w="${where}">${esc(t("app", "upsellBtn"))}</button></div>`;
}

function keepCard(): string {
  return `<aside class="card keep"><span class="chip">MailVault</span><h2>${esc(t("expiring", "keepH"))}</h2><p class="muted">${esc(t("expiring", "keepP"))}</p>
<ul>${tl("expiring", "keepList").map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
<button class="btn ink lg" style="width:100%" data-act="claim" data-w="expiring">${esc(t("expiring", "keepBtn"))}</button>
<div class="or">${esc(t("expiring", "or"))}</div>${wlForm("expiring", t("expiring", "send"), t("expiring", "remindNote"))}</aside>`;
}

function wlForm(source: string, btn: string, note: string, marketing = false): string {
  if (S.wlDone === source) return `<p class="chip ok" style="height:auto;padding:6px 10px;white-space:normal">✓ ${esc(t("busy", "thanks"))}</p>`;
  return `<form class="wl" data-act="wl" data-source="${source}"><div class="form"><label class="sr" for="wl-${source}">Email</label><input class="input" id="wl-${source}" type="email" required autocomplete="email" placeholder="${esc(t("expiring", "remindPh"))}"><button class="btn pri" type="submit">${esc(btn)}</button></div>
${marketing ? `<label class="check"><input type="checkbox" name="marketing"><span>${esc(t("busy", "marketing"))}</span></label>` : `<p class="check" style="cursor:default">${esc(note)}</p>`}</form>`;
}

function viewLive(): string {
  const h = hot();
  const banner = h
    ? `<div class="banner" role="alert">${IC.hourglass}<div class="t"><b>${fmtHtml(t("expiring", "banner"), { t: `<span class="mono" data-cd>${mmss(remaining())}</span>` })}</b><br>${esc(
        S.extendsLeft > 0 ? fmt(t("expiring", "bannerSub"), { n: S.extendsLeft }) : t("expiring", "bannerNoExt"),
      )}</div>${S.extendsLeft > 0 ? `<button class="btn pri lg" data-act="extend">${esc(t("expiring", "extend"))}</button>` : ""}</div>`
    : "";
  const hero = `<div class="copy">${heroFull}</div>`;
  if (h) {
    return `${banner}<section class="inbox-sec" style="padding-top:20px"><div style="display:flex;flex-direction:column;gap:16px">${addrCard()}${inboxPanel()}</div>${keepCard()}</section>`;
  }
  return `<section class="hero">${hero}${addrCard()}</section><section class="inbox-sec">${inboxPanel()}<div class="side">${newestOtp()}${upsell(S.copied.size ? "otp" : "side")}</div></section>`;
}

function viewReading(): string {
  const m = S.messages.find((x) => x.id === S.selected);
  const list = S.messages.map((x) => row(x, true)).join("");
  return `<header class="appbar"><button class="btn sm" data-act="back">${IC.back} ${esc(t("reader", "back"))}</button><div class="mini-addr"><span>${esc(S.address)}</span><button class="btn sm pri" data-act="copy-addr" aria-label="copy">${IC.copy}</button></div>
<span class="cd${hot() ? " hot" : ""} hide-m" data-cd-chip>${IC.clock} <span data-cd>${mmss(remaining())}</span></span><span class="live hide-m" data-conn>${connLabel()}</span></header>
<div class="read"><aside class="list"><div class="panel-h"><h2>${esc(t("app", "inbox"))}</h2><span class="chip">${esc(fmt(t("app", "nMsgs"), { n: S.messages.length }))}</span></div>${list}</aside>
<article class="pane" id="pane">${m ? paneHead(m) : ""}<div id="pane-body"><p class="muted">${esc(t("reader", "loading"))}</p></div></article></div>`;
}

function paneHead(m: Summary): string {
  const a = m.auth;
  const chip = (k: "spf" | "dkim" | "dmarc") => (a[k] ? `<span class="chip ${a[k] === "pass" ? "ok" : "warn"}">${a[k] === "pass" ? "✓" : "✕"} ${k.toUpperCase()}</span>` : "");
  return `<div class="row" style="flex-wrap:wrap">${chip("spf")}${chip("dkim")}${chip("dmarc")}<span class="sp"></span><button class="btn sm ghost" data-act="delete" title="${esc(t("reader", "delete"))}" aria-label="${esc(t("reader", "delete"))}">${IC.trash}</button></div>
<h1>${esc(m.subject || "—")}</h1><div class="row" style="gap:10px"><div class="av">${av(m)}</div><div style="min-width:0"><b>${esc(m.from.name || "")}</b> <span class="mono muted" style="font-size:12.5px">&lt;${esc(m.from.addr || "")}&gt;</span><br><small class="muted">${esc(t("reader", "to"))} <span class="mono">${esc(S.address)}</span></small></div><span class="sp"></span><small class="mono muted hide-m">${hhmm(m.at)}</small></div>
${m.spoof ? `<div class="banner" style="margin-top:14px"><div class="t">⚠ ${esc(t("reader", "spoofWarn"))}</div></div>` : ""}`;
}

function codeBox(code: string, id: number): string {
  return `<div class="card codebox"><div><div class="label" style="color:var(--ink)">${esc(t("reader", "code"))}</div><div style="font-size:12.5px;font-weight:600">${esc(t("reader", "codeAuto"))}</div></div><span class="code" data-testid="reader-otp">${esc(code)}</span><button class="btn lg pri" data-act="copy-otp" data-id="${id}" data-code="${esc(code)}">${IC.copy} ${esc(t("reader", "copyCode"))}</button></div>`;
}

function linkBox(m: Summary, link: { host: string; url: string }): string {
  const senderDom = registrable((m.from.addr || "").split("@")[1] || "");
  const match = senderDom && registrable(link.host) === senderDom;
  const punycode = /xn--/.test(link.host);
  return `<div class="card linkbox"><span class="ficon" style="width:30px;height:30px">${IC.ext}</span><div class="lt"><b>${esc(t("reader", "link"))}</b><small class="mono muted">${esc(link.url.replace(/^https?:\/\//, "").slice(0, 80))}</small></div>
<span class="chip ${match && !punycode ? "ok" : "warn"}">${esc(link.host)} · ${esc(match && !punycode ? t("reader", "linkMatch") : t("reader", "linkOther"))}</span><a class="btn hide-m" href="${esc(link.url)}" target="_blank" rel="noopener noreferrer" data-act="link">${esc(t("reader", "openLink"))}</a></div>`;
}

async function loadPane(): Promise<void> {
  const m = S.messages.find((x) => x.id === S.selected);
  const body = document.getElementById("pane-body");
  if (!m || !body) return;
  if (m.hidden) {
    body.innerHTML = `<div class="card note" style="margin-top:16px">${IC.lock}<div>${esc(t("app", "hiddenPv"))}</div></div>`;
    return;
  }
  try {
    let b64 = S.raw.get(m.id);
    let raw: Uint8Array;
    if (b64) raw = b64ToBytes(b64);
    else {
      const r = await fetch(`/api/v1/inbox/messages/${m.id}/raw`, { headers: { authorization: `Bearer ${S.token}` } });
      if (r.status === 410) return onExpired();
      if (!r.ok) throw new Error("raw");
      raw = new Uint8Array(await r.arrayBuffer());
    }
    const { parseMessage } = await import("./reader");
    const p = await parseMessage(raw, S.showImages);
    if (S.selected !== m.id) return;
    const code = m.spoof ? null : (m.otp?.code ?? p.otp);
    const link = m.links[0] ?? p.links[0];
    const mins = Math.max(1, Math.round(remaining() / 60));
    body.innerHTML = `${code ? codeBox(code, m.id) : ""}${link ? linkBox(m, link) : ""}
<div class="frame"><div class="fh"><span class="chip">${esc(t("reader", "cleaned"))}</span><span>${esc(fmt(t("reader", "imagesBlocked"), { n: p.blockedImages }))}</span><span class="sp"></span>${
      !S.showImages && p.blockedImages ? `<button class="btn sm" data-act="show-images">${esc(t("reader", "showImages"))}</button>` : ""
    }</div><iframe title="message" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer"></iframe></div>
${p.attachments
  .map(
    (a) =>
      `<div class="card att"><span class="ficon">${esc((a.name.split(".").pop() || "").slice(0, 4).toUpperCase())}</span><div style="flex:1;min-width:0"><b>${esc(a.name)}</b> <small class="muted">· ${Math.ceil(a.size / 1024)} KB</small><br><small class="muted">${esc(t("reader", "attachments"))}</small></div>${
        a.url ? `<a class="btn" href="${esc(a.url)}" download="${esc(a.name)}">${IC.dl} ${esc(t("reader", "download"))}</a>` : `<span class="chip warn">${esc(t("reader", "blocked"))}</span>`
      }</div>`,
  )
  .join("")}
<div class="card nudge"><div style="flex:1;font-size:13.5px"><b>${esc(t("reader", "nudgeB"))}</b> ${esc(fmt(t("reader", "nudgeT"), { m: mins }))}</div><button class="btn ink" data-act="claim" data-w="reader">MailVault →</button></div>`;
    const frame = body.querySelector("iframe")!;
    frame.srcdoc = p.srcdoc;
    frame.style.height = "60vh";
  } catch {
    body.innerHTML = `<p class="muted">${esc(t("reader", "unavailable"))}</p>`;
  }
}

function viewExpired(): string {
  const last = S.last;
  const addr = last?.address || "";
  const [local, domain] = addr ? addr.split("@") : ["", ""];
  const dead = addr
    ? `<div class="ghostcard"><div class="card addr dead"><div class="ahead"><span class="label">${esc(t("app", "yourAddress"))}</span></div><div class="addr-line"><span class="a"><span class="loc">${esc(local)}</span>@${esc(domain)}</span><span class="btn pri cp">${IC.copy} ${esc(t("app", "copy"))}</span></div><div class="prog"><div class="bar"><i style="width:0"></i></div></div></div><span class="stamp">${esc(t("expired", "stamp"))}</span></div>`
    : "";
  return `<section class="ex"><div>${last ? `<span class="chip warn"><span class="dot" style="background:currentColor"></span> ${esc(fmt(t("expired", "chip"), { t: hhmm(last.at) }))}</span>` : ""}
<h1 style="margin-top:14px">${esc(t("expired", "h1a"))}<br><span class="hl">${esc(t("expired", "h1b"))}</span></h1>
<p class="lead">${addr ? fmtHtml(t("expired", "lead"), { a: `<span class="mono" style="font-weight:600">${esc(addr)}</span>`, n: String(last?.n ?? 0) }) : esc(t("expired", "leadNone"))}</p>
<div class="row" style="flex-wrap:wrap"><button class="btn pri lg" data-act="create">${IC.spark} ${esc(t("expired", "newBtn"))}</button><button class="btn lg" data-act="create" data-ttl="600">${esc(t("app", "ttl10"))}</button><button class="btn lg" data-act="create" data-ttl="3600">${esc(t("app", "ttl60"))}</button></div>
<div class="card receipt"><div class="r"><span>${esc(t("expired", "r1"))}</span><b class="mono">${last?.n ?? 0}</b></div><div class="r"><span>${esc(t("expired", "r2"))}</span><b class="mono">${last?.n ?? 0} / ${last?.n ?? 0}</b></div><div class="r"><span>${esc(t("expired", "r3"))}</span><b>${esc(t("expired", "r3v"))}</b></div></div></div>
<div style="display:flex;flex-direction:column;gap:24px">${dead}<div class="card upsell" style="padding:20px"><span class="chip">MailVault</span><h3 style="font-size:22px">${esc(t("expired", "upsellH"))}</h3><p>${esc(t("expired", "upsellP"))}</p><a class="btn ink" href="${esc(cfg.mailvault)}/register?src=temp&amp;w=expired" rel="noopener" data-act="cta" data-w="expired">${esc(t("expired", "upsellBtn"))}</a>
<div class="or">${esc(t("expiring", "or"))}</div>${wlForm("expired", t("expiring", "send"), t("expiring", "remindNote"))}</div></div></section>`;
}

function viewBusy(): string {
  const reset = S.busy.resetAt || nextReset();
  const ratio = S.busy.ratio;
  // RED means ≥ 80 % of a quota is gone; BLACK ≥ 95 % (DESIGN.md §11)
  const floor = S.mode === "BLACK" ? 95 : 80;
  const pct = ratio === null ? 100 : Math.min(100, Math.max(floor, Math.round(ratio * 100)));
  const s = Math.max(0, Math.floor((reset - Date.now()) / 1000));
  return `<section class="busy"><div><span class="chip warn">${esc(t("busy", "chip"))}</span>
<h1 style="margin-top:16px">${esc(t("busy", "h1a"))}<br><span class="hl">${esc(t("busy", "h1b"))}</span></h1>
<p class="lead">${fmtHtml(t("busy", "lead"), { reset: `<b>${esc(t("busy", "reset"))}</b>` })}</p>
<div class="clock" data-clock><div><b data-h>${String(Math.floor(s / 3600)).padStart(2, "0")}</b><small>${esc(t("busy", "h"))}</small></div><div><b data-m>${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}</b><small>${esc(t("busy", "m"))}</small></div><div><b data-s>${String(s % 60).padStart(2, "0")}</b><small>${esc(t("busy", "s"))}</small></div></div>
<div class="card meter"><div class="row" style="margin-bottom:8px"><span class="label" style="color:var(--ink)">${esc(t("busy", "quota"))}</span><span class="sp"></span><b class="mono">${pct}%</b></div><div class="bar hot" style="height:8px"><i style="width:${pct}%"></i></div>
<div class="row" style="margin-top:12px;flex-wrap:wrap"><span class="chip ok">${esc(t("busy", "stillReceiving"))}</span><span class="chip">${esc(t("busy", "pageFree"))}</span></div></div></div>
<div style="display:flex;flex-direction:column;gap:16px"><div class="card keep"><span class="chip lemon">${esc(t("busy", "wlChip"))}</span><h2>${esc(t("busy", "wlH"))}</h2><p class="muted">${esc(t("busy", "wlP"))}</p>${wlForm("busy", t("busy", "wlBtn"), "", true)}</div>
<div class="card note">${IC.mail}<div><b>${esc(t("busy", "noteB"))}</b><br><span class="muted" style="font-size:13.5px">${esc(t("busy", "noteT"))}</span></div></div>
<div class="card upsell"><span class="chip">MailVault</span><h3>${esc(t("busy", "upsellH"))}</h3><p>${esc(t("busy", "upsellP"))}</p><a class="btn ink" href="${esc(cfg.mailvault)}/register?src=temp&amp;w=busy" rel="noopener" data-act="cta" data-w="busy">${esc(t("busy", "upsellBtn"))}</a></div>
<p class="statusline">${esc(t("busy", "status"))}: TEMP_BUSY · mode=${esc(S.mode === "BLACK" ? "black" : "red")}</p></div></section>`;
}

function viewClick(): string {
  return `<section class="hero"><div class="copy">${heroCopy}</div><div class="card addr"><div class="ahead"><span class="label">${esc(t("app", "yourAddress"))}</span></div><p class="muted" style="margin:6px 0 14px">${esc(t("app", "clickToCreate"))}</p><button class="btn pri lg" data-act="create">${IC.spark} ${esc(t("app", "createBtn"))}</button></div></section>`;
}

const heroEl = document.querySelector(".hero .copy");
const heroFull = heroEl ? heroEl.innerHTML : "";
const heroCopy = heroFull.replace(/^[\s\S]*?(<h1)/, "$1");

function preserveInputs(): Map<string, string> {
  const m = new Map<string, string>();
  app.querySelectorAll<HTMLInputElement>("input[id]").forEach((i) => m.set(i.id, i.type === "checkbox" ? String(i.checked) : i.value));
  return m;
}

function render(): void {
  const keep = preserveInputs();
  const focused = document.activeElement?.id;
  app.classList.toggle("wrap", S.view !== "reading");
  if (S.view === "live") app.innerHTML = viewLive();
  else if (S.view === "reading") app.innerHTML = viewReading();
  else if (S.view === "expired") app.innerHTML = viewExpired();
  else if (S.view === "busy") app.innerHTML = viewBusy();
  else if (S.view === "click") app.innerHTML = viewClick();
  if (seo) seo.hidden = S.view === "reading";
  document.body.dataset.view = S.view;
  keep.forEach((v, id) => {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (!el) return;
    if (el.type === "checkbox") el.checked = v === "true";
    else el.value = v;
  });
  if (focused) document.getElementById(focused)?.focus();
  if (S.view === "reading") void loadPane();
  if (S.qr && S.token) void drawQr();
}

function renderConn(): void {
  document.querySelectorAll("[data-conn]").forEach((el) => (el.innerHTML = connLabel()));
}

async function drawQr(): Promise<void> {
  const el = document.querySelector("[data-qr]");
  if (!el || !S.token) return;
  const { qrSvg } = await import("./qr");
  el.innerHTML = qrSvg(`${location.origin}${cfg.home}#t=${S.token}`);
}

let wasHot = false;
window.setInterval(() => {
  if (S.view === "busy") {
    const s = Math.max(0, Math.floor(((S.busy.resetAt || nextReset()) - Date.now()) / 1000));
    const set = (sel: string, v: number) => {
      const el = document.querySelector(sel);
      if (el) el.textContent = String(v).padStart(2, "0");
    };
    set("[data-h]", Math.floor(s / 3600));
    set("[data-m]", Math.floor((s % 3600) / 60));
    set("[data-s]", s % 60);
    if (s === 0) location.reload();
    return;
  }
  if (!S.address || (S.view !== "live" && S.view !== "reading")) return;
  const r = remaining();
  if (r <= 0) return onExpired();
  document.querySelectorAll("[data-cd]").forEach((el) => (el.textContent = mmss(r)));
  const bar = document.querySelector<HTMLElement>("[data-bar]");
  if (bar) bar.style.width = `${Math.round((r / Math.max(1, (S.expiresAt - S.createdAt) / 1000)) * 100)}%`;
  const h = hot();
  if (h !== wasHot && S.view === "live") {
    wasHot = h;
    render();
  }
  document.querySelectorAll("[data-cd-chip]").forEach((el) => el.classList.toggle("hot", r <= HOT_SEC));
}, 1000);

// ------------------------------------------------------------------------------ actions

async function newInbox(ttl?: number, domain?: string): Promise<void> {
  const replace = S.token;
  if (ttl) S.ttl = ttl;
  S.view = S.view === "expired" || S.view === "click" ? "live" : S.view;
  await connect({ create: true, replace, ttl: S.ttl, domain });
}

async function submitWl(form: HTMLFormElement): Promise<void> {
  const source = form.dataset.source || "busy";
  const input = form.querySelector<HTMLInputElement>("input[type=email]")!;
  const email = input.value.trim().toLowerCase();
  const marketing = !!form.querySelector<HTMLInputElement>("input[name=marketing]")?.checked;
  const btn = form.querySelector<HTMLButtonElement>("button[type=submit]");
  if (btn) btn.disabled = true;
  const payload = { email, lang: cfg.lang, source, marketing, pow: await pow(email) };
  try {
    const r = await fetch("/api/v1/waitlist", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    if (r.status === 400) {
      toast(t("errors", "bad_email"));
      if (btn) btn.disabled = false;
      return;
    }
    if (!r.ok) throw new Error(String(r.status));
    S.wlDone = source;
    toast(t("busy", "thanks"));
  } catch {
    storage()?.setItem(WL_KEY, JSON.stringify({ ...payload, retryAt: S.busy.resetAt || nextReset() }));
    S.wlDone = source;
    toast(t("busy", "savedOffline"));
  }
  render();
}

async function retryWaitlist(): Promise<void> {
  const raw = storage()?.getItem(WL_KEY);
  if (!raw) return;
  try {
    const p = JSON.parse(raw) as { retryAt: number };
    if (Date.now() < p.retryAt) return;
    const r = await fetch("/api/v1/waitlist", { method: "POST", headers: { "content-type": "application/json" }, body: raw });
    if (r.ok || r.status === 400) storage()?.removeItem(WL_KEY);
  } catch {
    /* later */
  }
}

async function claim(where: string): Promise<void> {
  ev("cta_click", where);
  const fallback = `${cfg.mailvault}/register?src=temp&w=${encodeURIComponent(where)}`;
  const win = window.open("about:blank", "_blank", "noopener");
  let url = fallback;
  if (S.token) {
    try {
      const r = await apiCall("/api/v1/claim", "POST", {});
      if (r.ok) url = ((await r.json()) as { url: string }).url;
    } catch {
      /* fallback */
    }
  }
  if (win) win.location.href = url;
  else location.href = url;
}

document.addEventListener("click", (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
  if (!el) return;
  const act = el.dataset.act;
  switch (act) {
    case "copy-addr":
      if (S.address) void copyText(S.address).then(() => toast(t("app", "addrCopied")));
      break;
    case "copy-otp": {
      e.stopPropagation();
      const code = el.dataset.code || "";
      const id = Number(el.dataset.id);
      void copyText(code).then(() => {
        S.copied.add(id);
        ev("otp_copied", S.view);
        toast(fmt(t("app", "codeCopied"), { code }));
        render();
      });
      break;
    }
    case "change":
      void newInbox();
      break;
    case "ttl":
      if (Number(el.dataset.ttl) !== S.ttl) void newInbox(Number(el.dataset.ttl));
      break;
    case "qr":
      S.qr = !S.qr;
      render();
      break;
    case "delete":
      if (S.token && confirm(t("app", "deleteConfirm"))) {
        void apiCall("/api/v1/inbox", "DELETE").finally(() => onExpired());
      }
      break;
    case "extend":
      void apiCall("/api/v1/inbox/extend").then(async (r) => {
        if (r.ok) {
          const j = (await r.json()) as { expiresAt: number; extendsLeft: number };
          S.expiresAt = j.expiresAt;
          S.extendsLeft = j.extendsLeft;
          wasHot = false;
          render();
        } else if (r.status === 410) onExpired();
      });
      break;
    case "open": {
      const id = Number(el.dataset.id);
      S.selected = id;
      S.fresh.delete(id);
      S.showImages = false;
      S.view = "reading";
      document.title = document.title.replace(/^\(\d+\) /, "");
      render();
      window.scrollTo(0, 0);
      break;
    }
    case "back":
      S.view = "live";
      S.selected = null;
      render();
      break;
    case "show-images":
      S.showImages = true;
      void loadPane();
      break;
    case "create":
      void newInbox(el.dataset.ttl ? Number(el.dataset.ttl) : undefined);
      break;
    case "claim":
      void claim(el.dataset.w || "side");
      break;
    case "cta":
      ev("cta_click", el.dataset.w || "");
      break;
    case "link":
      ev("link_opened");
      break;
  }
});

document.addEventListener("keydown", (e) => {
  const el = e.target as HTMLElement;
  if ((e.key === "Enter" || e.key === " ") && el.dataset?.act === "open") {
    e.preventDefault();
    el.click();
  }
});

document.addEventListener("change", (e) => {
  const el = e.target as HTMLSelectElement;
  if (el.dataset?.act === "domain" && S.address && el.value !== S.address.split("@")[1]) void newInbox(undefined, el.value);
});

document.addEventListener("submit", (e) => {
  const form = e.target as HTMLFormElement;
  if (form.dataset.act === "wl") {
    e.preventDefault();
    void submitWl(form);
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  document.title = document.title.replace(/^\(\d+\) /, "");
  if (S.token && (!ws || ws.readyState === WebSocket.CLOSED) && S.conn !== "polling" && (S.view === "live" || S.view === "reading")) void connect();
});

function langHint(): void {
  try {
    const want = (navigator.language || "").slice(0, 2);
    if (!cfg.hints?.[want] || want === cfg.lang || storage()?.getItem("mvt.nohint")) return;
    const bar = document.getElementById("langhint");
    if (!bar) return;
    bar.innerHTML = `<span>${esc(cfg.hints[want].text)}</span><a class="btn sm" href="${esc(cfg.paths[want])}">${esc(cfg.hints[want].go)}</a><button class="btn sm ghost" aria-label="close" id="nohint">✕</button>`;
    bar.hidden = false;
    document.getElementById("nohint")?.addEventListener("click", () => {
      storage()?.setItem("mvt.nohint", "1");
      bar.hidden = true;
    });
  } catch {
    /* optional */
  }
}

// ---------------------------------------------------------------------------------- boot

function boot(): void {
  const m = /[#&]t=(mvt1\.[A-Za-z0-9_\-.]+)/.exec(location.hash);
  if (m) {
    saveToken(m[1]!);
    history.replaceState(null, "", location.pathname + location.search);
  } else S.token = storage()?.getItem(TOKEN_KEY) ?? null;
  langHint();
  void retryWaitlist();
  if (S.token) void connect();
  else void connect({ create: true, auto: true });
}

boot();
