import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { copyText } from "../../lib/clipboard";
import { navigate } from "../../lib/router";
import { IconArrowLeft, IconClock, IconClose, IconCopy, IconExternal, IconLock, IconRefresh } from "../Icons";
import { TempClient, takeHandoff, type Acceptance, type TempMsg } from "./tempClient";
import { tempLang, tt, type TempKey, type TempLang } from "./tempStrings";
import type { Parsed } from "./tempReader";

/**
 * Tempmail card on the MailVault landing (plan/DIFFERENTIATION.md T1–T5, owner correction
 * 2026-12-28: a card that pulls traffic, never a site of its own). Compact by design: a
 * fresh sealed address, live list with one-tap OTP, a small sandboxed reader, countdown,
 * domain picker with the Acceptance Map hint, QR hand-off, and the way out to MailVault.
 *
 * The inbox is created only when the card scrolls into view, so landing visits that never
 * reach it cost the temp plane nothing.
 */

function mmss(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
function hhmm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function groupCode(code: string): string {
  return /^\d{6}$/.test(code) ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}
function registrable(host: string): string {
  const p = host.toLowerCase().split(".");
  const two = p.slice(-2).join(".");
  return /^(co|com|ne|or|ac|go|gov|edu|net|org)\.[a-z]{2}$/.test(two) ? p.slice(-3).join(".") : two;
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

export function TempMailCard({ lang: forced }: { lang?: TempLang } = {}) {
  const l = forced ?? tempLang();
  const T = (k: TempKey, v?: Record<string, string | number>) => tt(l, k, v);
  const client = useMemo(() => new TempClient(l), [l]);
  const s = useSyncExternalStore(client.subscribe, client.getState);
  const root = useRef<HTMLDivElement>(null);
  const tsHost = useRef<HTMLDivElement>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<number | "addr" | null>(null);
  const [panel, setPanel] = useState<null | "where" | "qr" | "way">(null);
  const [open, setOpen] = useState<TempMsg | null>(null);
  const now = useNow(s.view === "live");
  const left = Math.max(0, (s.expiresAt - now) / 1000);

  // start when visible (or right away after a phone hand-off)
  useEffect(() => {
    client.tsHost = tsHost.current;
    const handoff = takeHandoff();
    if (handoff) {
      client.start();
      root.current?.scrollIntoView({ block: "center" });
      return () => client.stop();
    }
    const el = root.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      client.start();
      return () => client.stop();
    }
    const io = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) {
        io.disconnect();
        client.start();
      }
    });
    io.observe(el);
    return () => {
      io.disconnect();
      client.stop();
    };
  }, [client]);

  useEffect(() => {
    if (s.view === "live" && s.expiresAt && left <= 0) client.expire();
  }, [left, s.view, s.expiresAt, client]);

  // warm the reader chunk (postal-mime + DOMPurify) as soon as there is mail to open
  const hasMail = s.messages.length > 0;
  useEffect(() => {
    if (hasMail) void import("./tempReader");
  }, [hasMail]);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 2000);
    return () => clearTimeout(id);
  }, [toast]);

  const flash = (msg: string) => setToast(msg);
  const copyAddr = () => {
    if (!s.address) return;
    void copyText(s.address).then(() => {
      setCopiedId("addr");
      flash(T("addrCopied"));
    });
  };
  const copyCode = (m: TempMsg) => {
    if (!m.otp) return;
    void copyText(m.otp).then(() => {
      setCopiedId(m.id);
      flash(T("codeCopied", { code: m.otp! }));
    });
  };
  const keep = async (why: "keep" | "blocked") => navigate(await client.claimPath(why));

  const [local, domain] = (s.address ?? "").split("@");
  const total = Math.max(1, (s.expiresAt - s.createdAt) / 1000);
  const hot = left > 0 && left <= 120;

  let body: JSX.Element;
  if (s.view === "expired") {
    body = (
      <div className="tm-state">
        <b>{T("expiredH")}</b>
        <p>{T("expiredP")}</p>
        <button type="button" className="tm-btn tm-btn--lemon" onClick={() => client.renew()}>
          {T("newBox")}
        </button>
      </div>
    );
  } else if (s.view === "busy") {
    body = (
      <div className="tm-state">
        <b>{T("busyH")}</b>
        <p>{T("busyP", { reset: T("reset") })}</p>
        <button type="button" className="tm-btn tm-btn--ink" onClick={() => void keep("keep")}>
          {T("wayKeep")} →
        </button>
      </div>
    );
  } else if (s.view === "click") {
    body = (
      <div className="tm-state">
        {s.error ? <p className="tm-err">{s.error === "network_blocked" ? T("netBlocked") : s.error === "rate_limited" ? T("slow") : T("error")}</p> : null}
        <button type="button" className="tm-btn tm-btn--lemon" onClick={() => client.renew()}>
          {T("clickCreate")}
        </button>
      </div>
    );
  } else {
    const ready = s.view === "live" && !!s.address;
    body = (
      <>
        <div className="tm-addr" data-testid="temp-address-row">
          {ready ? (
            <span className="tm-addr-text">
              <span className="tm-local" data-testid="temp-address">
                {local}
              </span>
              <span className="tm-at">@</span>
              <label className="sr-only" htmlFor="tm-domain">
                domain
              </label>
              <select id="tm-domain" className="tm-domain" value={domain} onChange={(e) => client.renew(e.target.value)} disabled={s.domains.length < 2}>
                {(s.domains.length ? s.domains : [domain!]).map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </span>
          ) : (
            <span className="tm-addr-text tm-skeleton">{T("creating")}</span>
          )}
          <button type="button" className="tm-btn tm-btn--lemon" onClick={copyAddr} disabled={!ready}>
            <IconCopy size={14} /> {copiedId === "addr" ? T("copied") : T("copy")}
          </button>
        </div>
        <div className="tm-tools">
          <button type="button" className="tm-link" onClick={() => client.renew()} disabled={!ready}>
            <IconRefresh size={13} /> {T("change")}
          </button>
          <button type="button" className="tm-link" aria-expanded={panel === "where"} onClick={() => setPanel(panel === "where" ? null : "where")} disabled={!ready}>
            {T("where")}
          </button>
          <button type="button" className="tm-link tm-hide-s" aria-expanded={panel === "qr"} onClick={() => setPanel(panel === "qr" ? null : "qr")} disabled={!ready}>
            {T("qr")}
          </button>
        </div>
        {panel === "where" && ready ? <WherePanel client={client} l={l} current={domain!} domains={s.domains} /> : null}
        {panel === "qr" && ready ? <QrPanel url={client.handoffUrl} hint={T("qrHint")} /> : null}
        <div className="tm-list" aria-live="polite">
          <div className="tm-list-h">
            <span>{T("inbox")}</span>
            <span className="tm-count" data-testid="temp-count">
              {T("nMsgs", { n: s.messages.length })}
            </span>
          </div>
          {s.messages.length === 0 ? (
            <div className="tm-wait">
              <span className={`tm-dot${s.conn === "live" ? "" : " is-off"}`} aria-hidden="true" />
              {T("waiting")}
            </div>
          ) : (
            s.messages.slice(0, 6).map((m) => (
              <div key={m.id} className="tm-row" role="button" tabIndex={0} onClick={() => setOpen(m)} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && setOpen(m)}>
                <span className="tm-av" aria-hidden="true">
                  {m.hidden ? <IconLock size={12} /> : ((m.fromName || m.fromAddr || "?").trim()[0] || "?").toUpperCase()}
                </span>
                <span className="tm-row-main">
                  <span className="tm-row-top">
                    <b>{m.fromName || m.fromAddr || "?"}</b>
                    <time>{hhmm(m.at)}</time>
                  </span>
                  <span className="tm-row-subj">{m.unreadable ? T("unreadable") : m.hidden ? T("hiddenBank") : m.subject || "—"}</span>
                </span>
                {m.otp && !m.spoof ? (
                  <button
                    type="button"
                    className={`tm-otp${copiedId === m.id ? " is-done" : ""}`}
                    data-testid="temp-otp"
                    aria-label={`${T("tapCopy")} ${m.otp}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      copyCode(m);
                    }}
                  >
                    {groupCode(m.otp)}
                  </button>
                ) : null}
              </div>
            ))
          )}
        </div>
        <div className="tm-foot">
          <div className={`tm-bar${hot ? " is-hot" : ""}`} aria-hidden="true">
            <i style={{ width: `${Math.round((left / total) * 100)}%` }} />
          </div>
          <div className="tm-foot-row">
            <button type="button" className="tm-btn tm-btn--ink" onClick={() => void keep("keep")} disabled={!ready} data-testid="temp-keep">
              {T("keep")} →
            </button>
            <button type="button" className="tm-link" aria-expanded={panel === "way"} onClick={() => setPanel(panel === "way" ? null : "way")} disabled={!ready}>
              {T("rejectedQ")}
            </button>
          </div>
          {panel === "way" && ready ? <WayOut client={client} l={l} domains={s.domains} current={domain!} onKeep={() => void keep("blocked")} /> : null}
        </div>
      </>
    );
  }

  return (
    <div className="tm-card" ref={root} data-testid="temp-card" data-view={s.view}>
      <div className="tm-head">
        <span className="tm-label">{T("label")}</span>
        {s.sealed && s.view === "live" ? (
          <span className="tm-chip" title={T("sealedTip")} data-testid="temp-sealed">
            <IconLock size={11} /> {T("sealed")}
          </span>
        ) : null}
        <span className="tm-sp" />
        {s.view === "live" && s.expiresAt ? (
          <span className={`tm-chip tm-chip--time${hot ? " is-hot" : ""}`} title={T("autoDelete", { t: hhmm(s.expiresAt) })}>
            <IconClock size={11} /> {T("left")} {mmss(left)}
          </span>
        ) : null}
      </div>
      {body}
      <div ref={tsHost} className="tm-ts" />
      {toast ? (
        <div className="tm-toast" role="status">
          {toast}
        </div>
      ) : null}
      {open ? <Reader client={client} l={l} m={open} address={s.address ?? ""} onClose={() => setOpen(null)} onCopy={copyCode} /> : null}
    </div>
  );
}

function recencyKey(r: Acceptance["domains"][number]["recency"]): TempKey {
  return r === "6h" ? "r6h" : r === "24h" ? "r24h" : "r7d";
}

function WherePanel({ client, l, current, domains }: { client: TempClient; l: TempLang; current: string; domains: string[] }) {
  const T = (k: TempKey, v?: Record<string, string | number>) => tt(l, k, v);
  const [q, setQ] = useState("");
  const [res, setRes] = useState<{ q: string; sites: Acceptance[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (!q.trim()) return;
    setBusy(true);
    const r = await client.acceptance(q.trim()).catch(() => ({ q: null, sites: [] }));
    setRes({ q: r.q ?? q.trim(), sites: r.sites });
    setBusy(false);
  };
  return (
    <div className="tm-panel" data-testid="temp-where">
      <form
        className="tm-form"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        <label className="sr-only" htmlFor="tm-where">
          {T("where")}
        </label>
        <input id="tm-where" className="tm-input" value={q} placeholder={T("wherePh")} onChange={(e) => setQ(e.target.value)} autoComplete="off" />
        <button type="submit" className="tm-btn" disabled={busy}>
          {T("whereCheck")}
        </button>
      </form>
      {res ? (
        res.sites.length ? (
          res.sites.slice(0, 3).map((site) => {
            const best = site.domains.find((d) => d.domain === site.recommend) ?? site.domains[0]!;
            return (
              <div key={site.site} className="tm-proof">
                <span className="tm-proof-ok" aria-hidden="true">
                  ✓
                </span>
                <span className="tm-proof-t">
                  {T("whereProof", { site: site.site, domain: best.domain })} <small>· {T(recencyKey(best.recency))}</small>
                  {best.rejected ? <small className="tm-warn"> · {T("whereRej", { n: best.rejected })}</small> : null}
                </span>
                {site.recommend && site.recommend !== current && domains.includes(site.recommend) ? (
                  <button type="button" className="tm-btn" onClick={() => client.renew(site.recommend!)}>
                    {T("whereUse")}
                  </button>
                ) : site.recommend === current ? (
                  <span className="tm-chip">{T("whereUsing")}</span>
                ) : null}
              </div>
            );
          })
        ) : (
          <p className="tm-muted">{T("whereNone", { q: res.q })}</p>
        )
      ) : null}
    </div>
  );
}

function QrPanel({ url, hint }: { url: string | null; hint: string }) {
  const [svg, setSvg] = useState<string | null>(null);
  useEffect(() => {
    if (!url) return;
    let live = true;
    void import("qrcode-generator").then(({ default: qrcode }) => {
      const q = qrcode(0, "M");
      q.addData(url);
      q.make();
      if (live) setSvg(q.createSvgTag({ cellSize: 3, margin: 0, scalable: true }));
    });
    return () => {
      live = false;
    };
  }, [url]);
  return (
    <div className="tm-panel tm-qr" data-testid="temp-qr">
      {/* qrcode-generator emits a self-contained <svg> of rects built from the URL only */}
      <div className="tm-qr-img" dangerouslySetInnerHTML={{ __html: svg ?? "" }} />
      <p className="tm-muted">{hint}</p>
    </div>
  );
}

function WayOut({ client, l, domains, current, onKeep }: { client: TempClient; l: TempLang; domains: string[]; current: string; onKeep: () => void }) {
  const T = (k: TempKey) => tt(l, k);
  const [site, setSite] = useState("");
  const other = domains.find((d) => d !== current);
  return (
    <div className="tm-panel" data-testid="temp-wayout">
      <b className="tm-panel-h">{T("wayH")}</b>
      <p className="tm-muted">{T("wayP")}</p>
      <label className="sr-only" htmlFor="tm-site">
        {T("waySite")}
      </label>
      <input id="tm-site" className="tm-input" value={site} placeholder={T("waySite")} onChange={(e) => setSite(e.target.value)} autoComplete="off" />
      <div className="tm-way-acts">
        {other ? (
          <button
            type="button"
            className="tm-btn"
            onClick={() => {
              void client.reportRejected(site);
              client.renew(other);
            }}
          >
            {T("wayOther")}
          </button>
        ) : null}
        <button
          type="button"
          className="tm-btn tm-btn--ink"
          onClick={() => {
            void client.reportRejected(site);
            onKeep();
          }}
        >
          {T("wayKeep")} →
        </button>
      </div>
      <p className="tm-muted tm-small">{T("wayNote")}</p>
    </div>
  );
}

function Reader({ client, l, m, address, onClose, onCopy }: { client: TempClient; l: TempLang; m: TempMsg; address: string; onClose: () => void; onCopy: (m: TempMsg) => void }) {
  const T = (k: TempKey, v?: Record<string, string | number>) => tt(l, k, v);
  const [p, setP] = useState<Parsed | null>(null);
  const [failed, setFailed] = useState(false);
  const [images, setImages] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (m.hidden || m.unreadable) return;
    let live = true;
    void (async () => {
      try {
        const raw = await client.raw(m);
        const { parseMessage } = await import("./tempReader");
        const parsed = await parseMessage(raw, images);
        if (live) setP(parsed);
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => {
      live = false;
    };
  }, [client, m, images]);
  useEffect(() => {
    dialog.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const link = m.links[0] ?? p?.links[0];
  const senderDom = registrable((m.fromAddr || "").split("@")[1] || "");
  const match = !!link && !!senderDom && registrable(link.host) === senderDom && !/xn--/.test(link.host);
  const code = m.spoof ? null : (m.otp ?? p?.otp ?? null);
  return (
    <div className="tm-modal" role="presentation" onClick={onClose}>
      <div className="tm-dialog" role="dialog" aria-modal="true" aria-label={m.subject || T("inbox")} tabIndex={-1} ref={dialog} onClick={(e) => e.stopPropagation()} data-testid="temp-reader">
        <div className="tm-dialog-h">
          <button type="button" className="tm-link" onClick={onClose}>
            <IconArrowLeft size={14} /> {T("back")}
          </button>
          <span className="tm-sp" />
          <button type="button" className="tm-icon" onClick={onClose} aria-label={T("close")}>
            <IconClose size={14} />
          </button>
        </div>
        <h3 className="tm-subj">{m.subject || "—"}</h3>
        <p className="tm-from">
          {T("from")} <b>{m.fromName || ""}</b> <span className="tm-mono">&lt;{m.fromAddr || ""}&gt;</span>
          <br />
          <span className="tm-mono tm-muted">{address}</span>
        </p>
        {m.spoof ? <p className="tm-warnbox">⚠ {T("spoof")}</p> : null}
        {m.hidden ? <p className="tm-warnbox">{T("hiddenBank")}</p> : null}
        {m.unreadable ? <p className="tm-warnbox">{T("unreadable")}</p> : null}
        {code ? (
          <div className="tm-codebox">
            <span className="tm-label">{T("code")}</span>
            <span className="tm-code" data-testid="temp-reader-otp">
              {code}
            </span>
            <button type="button" className="tm-btn tm-btn--lemon" onClick={() => onCopy({ ...m, otp: code })}>
              <IconCopy size={14} /> {T("copyCode")}
            </button>
          </div>
        ) : null}
        {link ? (
          <div className="tm-linkbox">
            <span className="tm-label">{T("link")}</span>
            <span className={`tm-chip${match ? " tm-chip--ok" : " tm-chip--warn"}`}>
              {link.host} · {match ? T("linkMatch") : T("linkOther")}
            </span>
            <a className="tm-btn" href={link.url} target="_blank" rel="noopener noreferrer">
              <IconExternal size={13} /> {T("open")}
            </a>
          </div>
        ) : null}
        {!m.hidden && !m.unreadable ? (
          failed ? (
            <p className="tm-muted">{T("unreadable")}</p>
          ) : p ? (
            <>
              {p.blockedImages && !images ? (
                <div className="tm-imgbar">
                  <span>{T("images", { n: p.blockedImages })}</span>
                  <button type="button" className="tm-link" onClick={() => setImages(true)}>
                    {T("showImages")}
                  </button>
                </div>
              ) : null}
              <iframe className="tm-frame" title="message" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerPolicy="no-referrer" srcDoc={p.srcdoc} />
              {p.attachments.map((a) => (
                <div key={a.name} className="tm-att">
                  <span className="tm-mono">{a.name}</span>
                  <small className="tm-muted">{Math.ceil(a.size / 1024)} KB</small>
                  <span className="tm-sp" />
                  {a.url ? (
                    <a className="tm-btn" href={a.url} download={a.name}>
                      {T("download")}
                    </a>
                  ) : (
                    <span className="tm-chip tm-chip--warn">{T("blockedFile")}</span>
                  )}
                </div>
              ))}
            </>
          ) : (
            <p className="tm-muted">{T("loading")}</p>
          )
        ) : null}
        <div className="tm-nudge">
          <span>{T("keepSub")}</span>
          <button
            type="button"
            className="tm-btn tm-btn--ink"
            onClick={() => {
              void client.claimPath("keep").then((path) => navigate(path));
            }}
          >
            {T("keep")} →
          </button>
        </div>
      </div>
    </div>
  );
}

/** The landing band: short pitch on the left, the card on the right (stacked on phones). */
export function TempMailSection() {
  const l = tempLang();
  const T = (k: TempKey) => tt(l, k);
  return (
    <section className="tm-band" id="tempmail" aria-labelledby="tm-title">
      <div className="mkt-container tm-band-grid">
        <div className="tm-copy">
          <span className="tm-eyebrow">{T("eyebrow")}</span>
          <h2 id="tm-title">
            {T("title")} <span className="tm-hl">{T("titleHl")}</span>
          </h2>
          <p>{T("lead")}</p>
          <ul className="tm-ticks">
            <li>{T("tick1")}</li>
            <li>{T("tick2")}</li>
            <li>{T("tick3")}</li>
          </ul>
          <a className="tm-policy" href="#/temp-policy">
            {T("policy")} →
          </a>
        </div>
        <TempMailCard lang={l} />
      </div>
    </section>
  );
}
