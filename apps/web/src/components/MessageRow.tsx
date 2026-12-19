import { useEffect, useState, useRef } from "react";
import { bimiLogoHref } from "../lib/api";
import { Link } from "../lib/router";
import { domainHueClass } from "../lib/domainIdentity";
import { relativeTime, senderName } from "../lib/format";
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
      aria-label={t("msg.copyCode")}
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
 * Clean Gmail-style Message Row:
 * - Desktop: 1 calm line (checkbox | star | sender | subject — preview | optional OTP | time)
 * - Mobile: 40px circular avatar (tap to select) | sender + time / subject / 1-line preview + star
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
        {onSelect ? (
          <label className="msg-check">
            <input
              type="checkbox"
              checked={!!selected}
              onChange={(e) => onSelect(m.id, (e.nativeEvent as MouseEvent).shiftKey)}
              aria-label={t("inbox.selectRow", { subject: m.subject || t("inbox.noSubject") })}
            />
          </label>
        ) : (
          <span className="msg-check" aria-hidden="true" />
        )}

        {/* Mobile Gmail circular avatar (tapping toggles selection) */}
        <button
          type="button"
          className={`msg-avatar-btn${selected ? " is-selected" : ""}`}
          aria-label={t("inbox.selectRow", { subject: m.subject || t("inbox.noSubject") })}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onSelect?.(m.id, false);
          }}
        >
          {selected ? (
            <IconCheck size={14} />
          ) : showBimi ? (
            <img
              src={bimiLogoHref(m.id)}
              alt=""
              width={24}
              height={24}
              style={{ borderRadius: "50%" }}
              onError={() => setBimiFailed(true)}
            />
          ) : (
            <Monogram name={displaySender} />
          )}
        </button>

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
            <IconStar size={15} fill={m.starred ? "currentColor" : "none"} />
          </button>
        ) : (
          <span className="star" aria-hidden="true" />
        )}

        <span className="msg-sender">{displaySender}</span>

        <span className="msg-line">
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
            {!scoped && m.domainName ? (
              <span className={`msg-domain-chip ${domainHueClass(m.domainName)}`}>
                {m.domainName}
              </span>
            ) : null}
            {m.threadCount && m.threadCount > 1 ? (
              <span className="msg-thread-count" title={t("inbox.nInThread", { n: m.threadCount })}>
                {m.threadCount}
              </span>
            ) : null}
            {spoofed ? (
              <span className="msg-warn">{t("inbox.spoofed")}</span>
            ) : m.spoofSuspicious ? (
              <span className="msg-warn">{t("inbox.homograph")}</span>
            ) : null}
            <span className="msg-subject">{m.subject || t("inbox.noSubject")}</span>
            {m.preview && !spoofed ? <span className="msg-preview">{m.preview}</span> : null}
          </Link>
          {!spoofed && !sent && m.primaryCode ? <CodeChip code={m.primaryCode} /> : null}
          {!spoofed && m.attachmentCount > 0 ? (
            <span className="msg-file" title={t("inbox.nAttachments", { n: m.attachmentCount })}>
              <IconPaperclip size={12} />
              <span className="sr-only" aria-hidden="true">
                📎
              </span>{" "}
              {m.attachmentCount}
            </span>
          ) : null}
        </span>

        <span className="msg-time">{relativeTime(m.receivedAt)}</span>
      </div>
    </li>
  );
}
