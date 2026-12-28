import { useState } from "react";
import type { FirewallLane, FirewallLaneSender } from "@mailvault/shared";
import { api, ApiClientError } from "../../lib/api";
import { listTime } from "../../lib/format";
import { t } from "../../lib/i18n";
import { BurnAliasDialog } from "../BurnAliasDialog";
import { IconCheck, IconShieldAlert } from "../Icons";
import { ErrorBanner } from "../ui";

/** A translated sentence with its site names in bold (the part the eye is looking for). */
function Emph({ text, owner, stranger }: { text: string; owner: string; stranger: string }) {
  const parts: string[] = [];
  let buf = "";
  for (const ch of text) {
    if (ch === "\u0001" || ch === "\u0002") {
      parts.push(buf, ch);
      buf = "";
    } else buf += ch;
  }
  parts.push(buf);
  return (
    <>
      {parts.map((p, i) =>
        p === "\u0001" ? <b key={i}>{owner}</b> : p === "\u0002" ? <b key={i}>{stranger}</b> : <span key={i}>{p}</span>,
      )}
    </>
  );
}

export interface LaneToast {
  text: string;
  aliasId: string;
  domain: string;
}

/**
 * Alias Firewall lanes, shown at the top of the Screener: one block per alias a stranger
 * wrote to. It says who the alias was made for and who is writing instead, so the owner can
 * tell which site leaked it. Per stranger: let them in on this alias, or send their mail to
 * Trash on this alias. Per alias: burn it and get a replacement.
 */
export function LeakLanes({
  lanes,
  openId,
  onOpen,
  onChanged,
  onToast,
}: {
  lanes: FirewallLane[];
  openId: string | null;
  onOpen: (messageId: string) => void;
  onChanged: () => void;
  onToast: (toast: LaneToast) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [gone, setGone] = useState<Set<string>>(() => new Set());
  const [burning, setBurning] = useState<FirewallLane | null>(null);

  const visible = lanes
    .map((l) => ({ ...l, senders: l.senders.filter((s) => !gone.has(`${l.aliasId}|${s.domain}`)) }))
    .filter((l) => l.senders.length > 0);
  if (visible.length === 0 && !burning) return null;
  const held = visible.reduce((n, l) => n + l.senders.reduce((m, s) => m + s.count, 0), 0);

  async function decide(lane: FirewallLane, s: FirewallLaneSender, decision: "allow" | "block") {
    const key = `${lane.aliasId}|${s.domain}`;
    if (busy) return;
    setBusy(key);
    setProblem(null);
    try {
      await api.firewallDecide(lane.aliasId, s.domain, decision);
      setGone((prev) => new Set(prev).add(key));
      onToast({
        text: t(decision === "allow" ? "fw.allowedToast" : "fw.blockedToast", { domain: s.domain, alias: lane.address }),
        aliasId: lane.aliasId,
        domain: s.domain,
      });
      onChanged();
    } catch (err) {
      setProblem(err instanceof ApiClientError ? err.message : t("scr.failed"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="fw-lanes" aria-label={t("fw.lanesLabel")}>
      <h3 className="fw-lanes-head">
        <span className="fw-flag">
          <IconShieldAlert size={12} />
          {t("fw.flag")}
        </span>
        <span className="fw-lanes-count">{t("fw.lanesCount", { aliases: visible.length, n: held })}</span>
      </h3>
      {problem ? <ErrorBanner message={problem} /> : null}
      {visible.map((lane) => {
        const owner = lane.madeFor ?? lane.owners[0] ?? null;
        const firstStranger = lane.senders[0]?.domain ?? "";
        return (
          <article key={lane.aliasId} className="fw-lane" data-alias={lane.address} aria-label={lane.address}>
            <header className="fw-lane-head">
              <div className="fw-lane-id">
                <span className="fw-lane-addr">{lane.address}</span>
                {lane.label ? <span className="fw-lane-label">{lane.label}</span> : null}
              </div>
              {lane.burned ? (
                <span className="fw-lane-burned">{t("fw.burnedChip")}</span>
              ) : (
                <button
                  type="button"
                  className="small"
                  aria-label={t("fw.burnLabel", { alias: lane.address })}
                  onClick={() => setBurning(lane)}
                >
                  {t("fw.burn")}
                </button>
              )}
            </header>
            <p className="fw-lane-warn">
              <Emph
                owner={owner ?? ""}
                stranger={firstStranger}
                text={
                  owner
                    ? t(lane.senders.length > 1 ? "fw.warnMany" : "fw.warnOne", {
                        owner: "\u0001",
                        stranger: "\u0002",
                        n: lane.senders.length - 1,
                      })
                    : t("fw.warnNoOwner", { stranger: "\u0002" })
                }
              />
              {lane.owners.length > 1 ? (
                <span className="fw-lane-owners"> {t("fw.alsoFor", { list: lane.owners.filter((o) => o !== owner).join(", ") })}</span>
              ) : null}
            </p>
            <ul className="fw-senders">
              {lane.senders.map((s) => {
                const key = `${lane.aliasId}|${s.domain}`;
                const more = s.count - s.messages.length;
                return (
                  <li key={s.domain} className="fw-sender" aria-busy={busy === key ? "true" : undefined}>
                    <div className="fw-sender-body">
                      <div className="scr-who">
                        <span className="scr-name">{s.name || s.domain}</span>
                        <span className="scr-addr">{s.sender}</span>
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
                              onClick={() => onOpen(m.id)}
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
                    <div className="scr-buttons fw-sender-actions">
                      <button
                        type="button"
                        className="small"
                        disabled={busy !== null}
                        aria-label={t("fw.allowLabel", { domain: s.domain, alias: lane.address })}
                        onClick={() => void decide(lane, s, "allow")}
                      >
                        <IconCheck size={13} />
                        <span>{t("fw.allow")}</span>
                      </button>
                      <button
                        type="button"
                        className="small"
                        disabled={busy !== null}
                        aria-label={t("fw.blockLabel", { domain: s.domain, alias: lane.address })}
                        onClick={() => void decide(lane, s, "block")}
                      >
                        {t("fw.block")}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </article>
        );
      })}
      {burning ? (
        <BurnAliasDialog
          aliasId={burning.aliasId}
          address={burning.address}
          onClose={() => {
            setBurning(null);
            onChanged();
          }}
        />
      ) : null}
    </section>
  );
}
