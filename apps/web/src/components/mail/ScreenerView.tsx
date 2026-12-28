import { useCallback, useEffect, useRef, useState } from "react";
import type { ScreenerList, ScreenerSender, SenderDecisionScope, SenderDecisionValue } from "@mailvault/shared";
import { api, ApiClientError } from "../../lib/api";
import { listTime } from "../../lib/format";
import { t } from "../../lib/i18n";
import { navigate } from "../../lib/router";
import { IconCheck } from "../Icons";
import { EmptyState, ErrorBanner, Monogram, SkeletonList } from "../ui";
import { LeakLanes } from "./LeakLanes";

type Toast =
  | { kind: "screener"; text: string; sender: string; scope: SenderDecisionScope }
  /** A decision in an Alias Firewall lane (one site on one alias). */
  | { kind: "lane"; text: string; aliasId: string; domain: string };

/**
 * The Screener (Sàng lọc): one card per first-time sender, newest first. "Cho vào" lets the
 * sender into the inbox for good; "Chặn" sends their mail to Trash for good. Both can be
 * undone from the toast, or later from Settings › Rules & screening.
 *
 * Keyboard: j / k (or ↓ / ↑) move between cards, y lets the sender in, n blocks, Enter opens
 * the newest message, z takes the last decision back while its toast is showing. Cards use a
 * roving tabindex, so Tab reaches the focused card and its buttons, and a screen reader hears
 * which sender a button decides on.
 */
export function ScreenerView({
  data,
  loading,
  error,
  wide,
  openId,
  onOpen,
  onChanged,
  onRetry,
}: {
  data: ScreenerList | null;
  loading: boolean;
  error: string | null;
  wide: boolean;
  openId: string | null;
  onOpen: (messageId: string) => void;
  onChanged: () => void;
  /** Loads the list again after it failed to load. */
  onRetry: () => void;
}) {
  const [focus, setFocus] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  // "Whole domain" ticked per sender; only offered where a domain decision is allowed.
  const [wholeDomain, setWholeDomain] = useState<Record<string, boolean>>({});
  // Cards just decided disappear at once; the next refresh confirms it.
  const [gone, setGone] = useState<Set<string>>(() => new Set());
  const listRef = useRef<HTMLUListElement | null>(null);

  const senders = (data?.senders ?? []).filter((s) => !gone.has(s.sender));

  useEffect(() => {
    // A refresh that no longer lists a hidden sender makes the hiding unnecessary.
    setGone((prev) => {
      if (prev.size === 0 || !data) return prev;
      const listed = new Set(data.senders.map((s) => s.sender));
      const next = new Set([...prev].filter((s) => listed.has(s)));
      return next.size === prev.size ? prev : next;
    });
  }, [data]);

  useEffect(() => {
    if (focus > senders.length - 1) setFocus(Math.max(0, senders.length - 1));
  }, [focus, senders.length]);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 8000);
    return () => window.clearTimeout(id);
  }, [toast]);

  const open = useCallback(
    (messageId: string) => {
      if (wide) onOpen(messageId);
      else navigate(`/messages/${encodeURIComponent(messageId)}`);
    },
    [wide, onOpen],
  );

  const decide = useCallback(
    async (s: ScreenerSender, decision: SenderDecisionValue) => {
      if (busy) return;
      const scope: SenderDecisionScope = s.domainDecisionAllowed && wholeDomain[s.sender] ? "domain" : "address";
      setBusy(s.sender);
      setProblem(null);
      try {
        await api.screenerDecide(s.sender, decision, scope);
        setGone((prev) => {
          const next = new Set(prev);
          if (scope === "domain") {
            for (const other of data?.senders ?? []) {
              if (other.domain === s.domain || other.domain.endsWith(`.${s.domain}`)) next.add(other.sender);
            }
          } else next.add(s.sender);
          return next;
        });
        const label = scope === "domain" ? `@${s.domain}` : s.name || s.sender;
        setToast({
          kind: "screener",
          text: t(decision === "allow" ? "scr.allowedToast" : "scr.blockedToast", { sender: label }),
          sender: s.sender,
          scope,
        });
        onChanged();
      } catch (err) {
        setProblem(err instanceof ApiClientError ? err.message : t("scr.failed"));
      } finally {
        setBusy(null);
      }
    },
    [busy, wholeDomain, data, onChanged],
  );

  const undo = useCallback(async () => {
    if (!toast) return;
    const target = toast;
    setToast(null);
    try {
      if (target.kind === "lane") await api.firewallUndo(target.aliasId, target.domain);
      else await api.screenerUndo({ sender: target.sender, scope: target.scope });
      setGone(new Set());
      onChanged();
    } catch (err) {
      setProblem(err instanceof ApiClientError ? err.message : t("scr.failed"));
    }
  }, [toast, onChanged]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      if (document.querySelector(".palette, .modal")) return;
      const el = document.activeElement;
      const typing =
        (el instanceof HTMLInputElement && el.type !== "checkbox") ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement ||
        (el instanceof HTMLElement &&
          (el.isContentEditable || Boolean(el.closest(".compose-win, .inbox-pane-reader"))));
      if (typing) return;
      const key = e.key;
      if ((key === "z" || key === "Z") && toast) {
        e.preventDefault();
        void undo();
        return;
      }
      if (senders.length === 0) return;
      const current = senders[Math.min(focus, senders.length - 1)];
      if (key === "j" || key === "ArrowDown" || key === "k" || key === "ArrowUp") {
        e.preventDefault();
        const step = key === "j" || key === "ArrowDown" ? 1 : -1;
        const next = Math.max(0, Math.min(senders.length - 1, focus + step));
        setFocus(next);
        const card = listRef.current?.querySelector<HTMLElement>(`[data-scr-index="${next}"]`);
        card?.scrollIntoView({ block: "nearest" });
        // Keep keyboard focus with the highlighted card when focus is already in the list.
        if (listRef.current?.contains(document.activeElement)) card?.focus({ preventScroll: true });
        return;
      }
      if (!current) return;
      if (key === "y" || key === "Y") {
        e.preventDefault();
        void decide(current, "allow");
      } else if (key === "n" || key === "N") {
        e.preventDefault();
        void decide(current, "block");
      } else if (key === "Enter" && current.messages[0] && !(el instanceof HTMLButtonElement)) {
        e.preventDefault();
        open(current.messages[0].id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [senders, focus, decide, open, toast, undo]);

  return (
    <div className="scr">
      {error ? (
        <div className="scr-error">
          <ErrorBanner message={error} />
          <button type="button" className="small" onClick={onRetry} disabled={loading}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}
      {problem ? <ErrorBanner message={problem} /> : null}

      {data && !data.enabled ? (
        <div className="scr-off">
          <span>{t("scr.off")}</span>
          <button type="button" className="small" onClick={() => navigate("/settings/rules")}>
            {t("scr.manage")}
          </button>
        </div>
      ) : null}

      {loading && !data ? <SkeletonList rows={4} /> : null}

      {data && (data.leaks?.length ?? 0) > 0 ? (
        <LeakLanes
          lanes={data.leaks}
          openId={openId}
          onOpen={open}
          onChanged={onChanged}
          onToast={(lt) => setToast({ kind: "lane", ...lt })}
        />
      ) : null}

      {data && senders.length === 0 && (data.leaks?.length ?? 0) === 0 && !error ? (
        <EmptyState art="mailbox" title={t("scr.empty")} hint={t("scr.emptyHint")} />
      ) : null}

      {senders.length > 0 ? (
        <>
          <p className="scr-intro">
            <span>{t("scr.intro")}</span>
            {wide ? <span className="scr-keys">{t("scr.keys")}</span> : null}
          </p>
          <ul className="scr-list" ref={listRef} aria-label={t("scr.list")}>
            {senders.map((s, i) => {
              const focused = i === focus;
              const display = s.name || s.sender;
              const more = s.count - s.messages.length;
              return (
                <li
                  key={s.sender}
                  className={`scr-card${focused ? " is-focused" : ""}`}
                  data-scr-index={i}
                  data-sender={s.sender}
                  tabIndex={focused ? 0 : -1}
                  aria-current={focused ? "true" : undefined}
                  aria-busy={busy === s.sender ? "true" : undefined}
                  aria-label={t("scr.cardLabel", { sender: s.name ? `${s.name} <${s.sender}>` : s.sender, n: s.count })}
                  onClick={() => setFocus(i)}
                  onFocus={() => setFocus(i)}
                >
                  <Monogram name={display} />
                  <div className="scr-body">
                    <div className="scr-who">
                      <span className="scr-name">{display}</span>
                      {s.name ? <span className="scr-addr">{s.sender}</span> : null}
                      <span className="scr-count">
                        {s.count === 1 ? t("scr.countOne") : t("scr.count", { n: s.count })}
                      </span>
                    </div>
                    <ul className="scr-msgs">
                      {s.messages.map((m) => (
                        <li key={m.id}>
                          <button
                            type="button"
                            className={`scr-msg${m.id === openId ? " is-open" : ""}${m.isRead ? "" : " is-unread"}`}
                            onClick={() => open(m.id)}
                          >
                            <span className="scr-subj">{m.subject || t("inbox.noSubject")}</span>
                            {m.preview ? <span className="scr-prev">{m.preview}</span> : null}
                            <time className="scr-time" dateTime={m.receivedAt}>
                              {listTime(m.receivedAt)}
                            </time>
                          </button>
                        </li>
                      ))}
                    </ul>
                    {more > 0 ? <span className="scr-more">{t("scr.more", { n: more })}</span> : null}
                  </div>
                  <div className="scr-actions">
                    {s.domainDecisionAllowed ? (
                      <label className="scr-domain" title={t("scr.wholeDomainHint", { domain: s.domain })}>
                        <input
                          type="checkbox"
                          checked={Boolean(wholeDomain[s.sender])}
                          onChange={(e) => setWholeDomain((prev) => ({ ...prev, [s.sender]: e.target.checked }))}
                        />
                        <span>{t("scr.wholeDomain", { domain: s.domain })}</span>
                      </label>
                    ) : null}
                    <div className="scr-buttons">
                      <button
                        type="button"
                        className={focused ? "small primary" : "small"}
                        disabled={busy !== null}
                        aria-keyshortcuts={focused ? "y" : undefined}
                        aria-label={t("scr.allowLabel", { sender: display })}
                        onClick={(e) => {
                          e.stopPropagation();
                          void decide(s, "allow");
                        }}
                      >
                        <IconCheck size={13} />
                        <span>{t("scr.allow")}</span>
                      </button>
                      <button
                        type="button"
                        className="small"
                        disabled={busy !== null}
                        aria-keyshortcuts={focused ? "n" : undefined}
                        aria-label={t("scr.blockLabel", { sender: display })}
                        onClick={(e) => {
                          e.stopPropagation();
                          void decide(s, "block");
                        }}
                      >
                        {t("scr.block")}
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      ) : null}

      {toast ? (
        <div className="toast-host">
          <div className="toast" role="status">
            <span>{toast.text}</span>
            <span className="actions">
              <button type="button" className="small primary" aria-keyshortcuts="z" onClick={() => void undo()}>
                {t("scr.undo")}
              </button>
              <button
                type="button"
                className="ghost small"
                aria-label={t("common.close")}
                onClick={() => setToast(null)}
              >
                ✕
              </button>
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
