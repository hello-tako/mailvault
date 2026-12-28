import { useEffect, useState, useRef } from "react";
import { bimiLogoHref } from "../lib/api";
import { Link } from "../lib/router";
import { domainHueClass } from "../lib/domainIdentity";
import { listTime, senderName } from "../lib/format";
import { copyText } from "../lib/clipboard";
import { t } from "../lib/i18n";
import { Monogram } from "./ui";
import { IconCheck, IconPaperclip, IconStar } from "./Icons";
import { AuthVerdict, MessageDirection } from "@mailvault/shared/constants";
import type { MessageSummary } from "@mailvault/shared";

function CodeChip({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1400);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <button
      type="button"
      className={`msg-code mono ${copied ? "is-copied" : ""}`}
      title={copied ? t("common.copied") : t("msg.copyCode")}
      aria-label={`${code} · ${t("msg.copyCode")}`}
      onClick={async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (await copyText(code)) setCopied(true);
      }}
    >
      {code}
      {copied ? (
        <span aria-hidden="true">
          <IconCheck size={12} />
        </span>
      ) : null}
    </button>
  );
}

/**
 * Meridian Spatial Mail Card (Apple Mail / Spark / Superhuman hierarchy):
 * - Crisp 34px rounded-square Sender Avatar (BIMI logo or colored Monogram) on EVERY viewport.
 * - Hovering the avatar (or selecting) cleanly swaps to the selection checkbox — zero permanent Gmail checkbox column.
 * - Clean 3-line scannable structure:
 *   Line 1: [Unread Cobalt Dot] Sender + Time + Subtle Star
 *   Line 2: Subject + optional Thread count
 *   Line 3: 1-line snippet preview + inline OTP chip / Domain tag / Spoof badge / Attachment count
 */
export function MsgItem({
  m,
  scoped,
  fresh,
  active,
  wide,
  openHref,
  selected,
  onOpen,
  onSelect,
  onStar,
  swipe = false,
  onSwipeArchive,
  onSwipeRead,
}: {
  m: MessageSummary;
  scoped?: boolean;
  fresh?: boolean;
  active?: boolean;
  wide?: boolean;
  openHref?: string;
  selected?: boolean;
  onOpen: (id: string | null) => void;
  onSelect?: (id: string, shift?: boolean) => void;
  onStar?: (m: MessageSummary) => void;
  swipe?: boolean;
  onSwipeArchive?: () => void;
  onSwipeRead?: () => void;
}) {
  const swipeStart = useRef<{ x: number; y: number } | null>(null);
  const swipedRef = useRef(false);
  const [bimiFailed, setBimiFailed] = useState(false);

  const sender = senderName(m.headerFrom, m.envelopeFrom);
  const sent = m.direction === MessageDirection.Out;
  const displaySender = sent ? `${t("msg.toPrefix")} ${m.headerTo || m.aliasAddress}` : sender;
  const showBimi =
    !sent && m.authVerdict === AuthVerdict.Trusted && Boolean(m.bimiLogoUrl) && !bimiFailed;
  const href = wide ? (openHref ?? `/inbox?open=${encodeURIComponent(m.id)}`) : `/messages/${m.id}`;
  const spoofed = !sent && m.authVerdict === AuthVerdict.Spoofed;

  return (
    <li
      className={`msg ${m.isRead ? "" : "unread"} ${fresh ? "is-live" : ""} ${active ? "is-active" : ""} ${selected ? "is-selected" : ""}`}
      data-verdict={m.authVerdict}
      data-msg-id={m.id}
      onPointerDown={
        swipe
          ? (e) => {
              if (e.pointerType !== "touch") return;
              swipedRef.current = false;
              swipeStart.current = { x: e.clientX, y: e.clientY };
            }
          : undefined
      }
      onPointerCancel={
        swipe
          ? () => {
              swipeStart.current = null;
            }
          : undefined
      }
      onPointerUp={
        swipe
          ? (e) => {
              const start = swipeStart.current;
              swipeStart.current = null;
              if (!start) return;
              const dx = e.clientX - start.x;
              const dy = Math.abs(e.clientY - start.y);
              if (dy > 48 || Math.abs(dx) < 64) return;
              swipedRef.current = true;
              if (dx < 0) onSwipeArchive?.();
              else onSwipeRead?.();
            }
          : undefined
      }
    >
      <div className="msg-row">
        {/* Unified Sender Avatar Slot — swaps to checkbox on hover or when selected */}
        <div className="msg-avatar-slot">
          <button
            type="button"
            className={`msg-avatar-btn${selected ? " is-selected" : ""}`}
            aria-label={t("inbox.selectRow", { subject: m.subject || t("inbox.noSubject") })}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onSelect?.(m.id, (e.nativeEvent as MouseEvent).shiftKey);
            }}
          >
            {selected ? (
              <IconCheck size={15} />
            ) : showBimi ? (
              <img className="rounded"
                src={bimiLogoHref(m.id)}
                alt=""
                width={22}
                height={22}
                onError={() => setBimiFailed(true)}
              />
            ) : (
              <Monogram name={displaySender} />
            )}
          </button>

          {onSelect ? (
            <label className="msg-check" onClick={(e) => e.stopPropagation()}>
              <input
                type="checkbox"
                checked={!!selected}
                onChange={(e) => onSelect(m.id, (e.nativeEvent as MouseEvent).shiftKey)}
                aria-label={t("inbox.selectRow", { subject: m.subject || t("inbox.noSubject") })}
              />
            </label>
          ) : null}
        </div>

        <div className="msg-card-body">
          {/* Line 1: Sender + Time + Star */}
          <div className="msg-card-top">
            <span className="msg-sender">
              {!m.isRead ? <span className="msg-unread-dot" aria-hidden="true" /> : null}
              {/* Which address it arrived at, as a colour — the name is in the reader and the scope pill. */}
              {!scoped && m.domainName ? (
                <span
                  className={`msg-id-dot ${domainHueClass(m.domainName)}`}
                  title={m.aliasAddress || m.domainName}
                  aria-hidden="true"
                />
              ) : null}
              <span className="msg-sender-name">{displaySender}</span>
            </span>

            <span className="msg-card-right">
              <span className="msg-time">{listTime(m.receivedAt)}</span>
              {onStar ? (
                <button
                  type="button"
                  className={`star ${m.starred ? "is-on" : ""}`}
                  aria-pressed={m.starred}
                  aria-label={t(m.starred ? "msg.unstar" : "msg.star")}
                  title={t(m.starred ? "msg.unstar" : "msg.star")}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onStar(m);
                  }}
                >
                  <IconStar size={14} fill={m.starred ? "currentColor" : "none"} />
                </button>
              ) : null}
            </span>
          </div>

          {/* Line 2 & 3: Subject + Preview + Metadata Chips */}
          <div className="msg-line">
            <Link
              to={href}
              className="msg-link"
              onClick={(e) => {
                if (swipedRef.current) {
                  swipedRef.current = false;
                  e.preventDefault();
                  return;
                }
                if (wide) {
                  e.preventDefault();
                  onOpen(m.id);
                }
              }}
            >
              <span className="msg-subject-row">
                <span className="msg-subject">{m.subject || t("inbox.noSubject")}</span>
                {m.threadCount && m.threadCount > 1 ? (
                  <span
                    className="msg-thread-count"
                    title={t("inbox.nInThread", { n: m.threadCount })}
                  >
                    {m.threadCount}
                  </span>
                ) : null}
              </span>
              {m.preview && !spoofed ? <span className="msg-preview">{m.preview}</span> : null}
            </Link>

            {spoofed ||
            m.spoofSuspicious ||
            (!spoofed && !sent && m.primaryCode) ||
            (!spoofed && m.attachmentCount > 0) ? (
              <div className="msg-meta-chips">
                {spoofed ? (
                  <span className="msg-warn">{t("inbox.spoofed")}</span>
                ) : m.spoofSuspicious ? (
                  <span className="msg-warn">{t("inbox.homograph")}</span>
                ) : null}
                {!spoofed && !sent && m.primaryCode ? <CodeChip code={m.primaryCode} /> : null}
                {!spoofed && m.attachmentCount > 0 ? (
                  <span
                    className="msg-file"
                    title={t("inbox.nAttachments", { n: m.attachmentCount })}
                  >
                    <IconPaperclip size={11} />
                    <span className="sr-only" aria-hidden="true">
                      📎
                    </span>
                    {m.attachmentCount}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </li>
  );
}
