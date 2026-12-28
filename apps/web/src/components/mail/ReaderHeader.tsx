import { useState } from "react";
import type { MessageDetail } from "@mailvault/shared";
import { AuthVerdict } from "@mailvault/shared/constants";
import { bimiLogoHref } from "../../lib/api";
import { senderName } from "../../lib/format";
import { lang, t } from "../../lib/i18n";
import { IconCheck, IconChevronDown } from "../Icons";
import { Monogram, cssVars } from "../ui";

interface Person {
  name: string;
  address: string;
}

/** "A <a@x>, \"B, C\" <b@y>, c@z" → people, quotes and commas inside names respected. */
export function parsePeople(raw: string | null | undefined): Person[] {
  if (!raw) return [];
  const out: Person[] = [];
  const re = /\s*(?:"((?:\\.|[^"\\])*)"|([^,<"]*?))\s*(?:<([^>]*)>)?\s*(?:,|;|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) && m[0].length > 0) {
    const name = (m[1] ?? m[2] ?? "").replace(/\\(.)/g, "$1").trim();
    const address = (m[3] ?? (name.includes("@") ? name : "")).trim();
    if (!name && !address) continue;
    out.push({ name: m[3] ? name : name.includes("@") ? "" : name, address });
    if (re.lastIndex >= raw.length) break;
  }
  return out;
}

const display = (p: Person) => p.name || p.address;

/** Today: "17:11"; this year: "28 thg 12, 17:11"; older: "28/12/2025". */
export function readerTime(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const locale = lang() === "vi" ? "vi-VN" : "en-GB";
  const hm = d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return hm;
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.toLocaleDateString(locale, { day: "numeric", month: "short" })}, ${hm}`;
  }
  return d.toLocaleDateString(locale, { day: "numeric", month: "numeric", year: "numeric" });
}

function fullDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const locale = lang() === "vi" ? "vi-VN" : "en-GB";
  return d.toLocaleString(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Who, when, to whom — in two quiet lines, the way a person reads an envelope.
 *
 *   [avatar]  GitHub ✓                         17:11
 *             tới hello-tako/mailvault +1 · qua 42emfh@… ▾
 *
 * Everything else an envelope carries (full addresses, Cc, Reply-To, the alias, the exact
 * date, SPF/DKIM/DMARC) is one tap away, never in monospace and never said twice.
 */
export function ReaderHeader({
  data,
  sent,
  verified,
}: {
  data: MessageDetail;
  sent: boolean;
  /** Clean, aligned authentication: a small check beside the name and nothing louder. */
  verified: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [bimiBroken, setBimiBroken] = useState(false);
  const alias = data.aliasAddress.toLowerCase();
  const from = parsePeople(data.headerFrom)[0] ?? { name: "", address: data.envelopeFrom };
  const fromAddress = (from.address || data.envelopeFrom).trim();
  const name = sent ? t("msg.youSent") : senderName(data.headerFrom, data.envelopeFrom);
  const to = parsePeople(data.headerTo);
  const cc = parsePeople(data.cc);
  const recipients = [...to, ...cc];
  const others = recipients.filter((p) => p.address.toLowerCase() !== alias);
  const onlyMe = !sent && others.length === 0;
  const listNames = (people: Person[]) =>
    people.length === 0
      ? ""
      : people.length === 1
        ? display(people[0]!)
        : `${display(people[0]!)} ${t("reader.toMore", { n: people.length - 1 })}`;
  const toLine = sent
    ? t("reader.youTo", { names: listNames(recipients) || data.headerTo || "—" })
    : onlyMe
      ? t("reader.toNames", { names: data.aliasAddress })
      : t("reader.toNames", { names: listNames(others) });
  const showVia = !sent && !onlyMe;
  const envelopeDiffers =
    !sent && data.envelopeFrom && data.envelopeFrom.toLowerCase() !== fromAddress.toLowerCase();
  const auth = data.auth;
  const domain = fromAddress.split("@")[1] ?? "";

  return (
    <header className="rd-head">
      {data.labels && data.labels.length > 0 ? (
        <div className="rd-labels">
          {data.labels.map((lbl) => (
            <span key={lbl.id} className="rd-label" style={cssVars({ "--label": lbl.color })}>
              <span className="label-dot" aria-hidden="true" />
              {lbl.name}
            </span>
          ))}
        </div>
      ) : null}
      <h1 className="rd-subject">{data.subject || t("inbox.noSubject")}</h1>
      <div className="rd-from">
        {!sent && data.authVerdict === AuthVerdict.Trusted && data.bimiLogoUrl && !bimiBroken ? (
          <img
            className="rd-avatar"
            src={bimiLogoHref(data.id)}
            alt={t("msg.bimiAlt")}
            width={36}
            height={36}
            onError={() => setBimiBroken(true)}
          />
        ) : (
          <Monogram name={sent ? data.aliasAddress : name} large />
        )}
        <div className="rd-who">
          <b className="rd-name">{name}</b>
          {verified ? (
            <span
              className="rd-verified"
              role="img"
              aria-label={t("reader.verifiedShort")}
              title={t("reader.verifiedShort")}
            >
              <IconCheck size={14} />
            </span>
          ) : null}
          {!sent && fromAddress ? <span className="rd-addr">{fromAddress}</span> : null}
        </div>
        <time className="rd-time" dateTime={data.receivedAt} title={fullDate(data.receivedAt)}>
          {readerTime(data.receivedAt)}
        </time>
        <button
          type="button"
          className="rd-to"
          aria-expanded={open}
          aria-controls={`rd-details-${data.id}`}
          title={t("reader.showDetails")}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="rd-to-names">{toLine}</span>
          {showVia ? (
            <span className="rd-via">· {t("reader.via", { address: data.aliasAddress })}</span>
          ) : null}
          <IconChevronDown size={14} />
        </button>
      </div>
      {open ? (
        <dl className="rd-details" id={`rd-details-${data.id}`}>
          <dt>{t("reader.dFrom")}</dt>
          <dd>
            {sent ? data.aliasAddress : data.headerFrom || data.envelopeFrom}
            {envelopeDiffers ? <span className="rd-faint"> · {data.envelopeFrom}</span> : null}
          </dd>
          {data.headerTo ? (
            <>
              <dt>{t("reader.dTo")}</dt>
              <dd>{data.headerTo}</dd>
            </>
          ) : null}
          {data.cc ? (
            <>
              <dt>{t("reader.dCc")}</dt>
              <dd>{data.cc}</dd>
            </>
          ) : null}
          {data.replyTo ? (
            <>
              <dt>{t("reader.dReplyTo")}</dt>
              <dd>{data.replyTo}</dd>
            </>
          ) : null}
          <dt>{t("reader.dMailbox")}</dt>
          <dd>
            {data.aliasAddress}
            {data.aliasLabel ? <span className="rd-faint"> · {data.aliasLabel}</span> : null}
          </dd>
          <dt>{t("reader.dDate")}</dt>
          <dd>{fullDate(data.receivedAt)}</dd>
          {!sent && auth?.observed ? (
            <>
              <dt>{t("reader.dAuth")}</dt>
              <dd>
                SPF {auth.spf ?? "—"} · DKIM {auth.dkim ?? "—"} · DMARC {auth.dmarc ?? "—"}
                {verified && domain ? (
                  <span className="rd-faint"> · {t("reader.authOk", { domain })}</span>
                ) : null}
              </dd>
            </>
          ) : null}
        </dl>
      ) : null}
    </header>
  );
}
