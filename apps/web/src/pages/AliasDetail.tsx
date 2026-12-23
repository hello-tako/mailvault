import { useEffect, useId, useState } from "react";
import { api, ApiClientError } from "../lib/api";
import { Link, navigate } from "../lib/router";
import { useAsync } from "../lib/useAsync";
import { fullTime, relativeTime } from "../lib/format";
import { t } from "../lib/i18n";
import { CopyButton, ErrorBanner, Loading } from "../components/ui";
import { PortalLinks } from "../components/PortalLinks";

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="card" style={{ padding: "10px 12px" }}>
      <div className="faint" style={{ fontSize: 12 }}>
        {label}
      </div>
      <div style={{ fontWeight: 600, marginTop: 2 }}>{value}</div>
    </div>
  );
}

export function AliasDetail({ id }: { id: string }) {
  const { data, error, loading, reload } = useAsync(() => api.getAlias(id), [id]);
  const { data: prefs, reload: reloadPrefs } = useAsync(() => api.listNotificationPrefs(), []);
  const [label, setLabel] = useState("");
  const [notes, setNotes] = useState("");
  const [signatureHtml, setSignatureHtml] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const fieldId = useId();

  // Re-seed the form whenever the server copy changes (including after a save).
  useEffect(() => {
    if (!data) return;
    setLabel(data.alias.label ?? "");
    setNotes(data.alias.notes ?? "");
    setSignatureHtml(data.alias.signatureHtml ?? "");
    setDirty(false);
  }, [data]);

  async function save() {
    if (saving) return;
    setSaving(true);
    setNotice(null);
    try {
      await api.updateAlias(id, {
        label: label.trim() || null,
        notes: notes.trim() || null,
        signatureHtml: signatureHtml.trim() || null,
      });
      setNotice({ tone: "ok", text: t("common.saved") });
      reload();
    } catch (e) {
      setNotice({ tone: "error", text: e instanceof ApiClientError ? e.message : t("common.saveFail") });
    } finally {
      setSaving(false);
    }
  }

  async function patch(changes: { pinned?: boolean; archived?: boolean }) {
    setNotice(null);
    try {
      await api.updateAlias(id, changes);
      reload();
    } catch (e) {
      setNotice({ tone: "error", text: e instanceof ApiClientError ? e.message : t("common.updateFail") });
    }
  }

  async function toggleMute(aliasId: string, currentlyMuted: boolean) {
    setNotice(null);
    try {
      await api.setNotificationPref({
        scopeType: "alias",
        scopeValue: aliasId,
        action: currentlyMuted ? "all" : "mute",
      });
      reloadPrefs();
    } catch (e) {
      setNotice({ tone: "error", text: e instanceof ApiClientError ? e.message : t("common.updateFail") });
    }
  }

  if (loading && !data) return <Loading />;

  const a = data?.alias;
  const notificationsMuted = !!a && !!prefs?.items.some(
    (p) => p.scopeType === "alias" && p.scopeValue === a.id && p.action === "mute",
  );
  const stats = data?.stats;

  return (
    <div className="page">
      <div style={{ marginBottom: 14 }}>
        <Link to="/aliases">{t("alias.back")}</Link>
      </div>

      {notice && (
        <div
          className={`banner ${notice.tone}`}
          role={notice.tone === "error" ? "alert" : "status"}
        >
          {notice.text}
        </div>
      )}
      {error && <ErrorBanner message={error} />}

      {a && stats && (
        <>
          <div className="card alias-hero-card">
            <div className="row spread wrap" style={{ gap: 12 }}>
              <div style={{ minWidth: 0 }}>
                <div className="row wrap" style={{ gap: 8, alignItems: "center", marginBottom: 4 }}>
                  <span className="mono-avatar alias-hero-avatar" aria-hidden="true">
                    {a.address.slice(0, 2).toUpperCase()}
                  </span>
                  <div>
                    <div className="alias-hero-address addr">{a.address}</div>
                    <div className="row wrap" style={{ gap: 6, marginTop: 4 }}>
                      <span className={`pill ${a.status === "ACTIVE" ? "ready" : "neutral"}`}>
                        {t(a.status === "ACTIVE" ? "alias.receiving" : "alias.notReceiving")}
                      </span>
                      <span className="pill neutral">{a.domainName}</span>
                      {a.label ? <span className="pill accent">{a.label}</span> : null}
                    </div>
                  </div>
                </div>
                <div className="faint" style={{ fontSize: 12, marginTop: 6 }}>
                  {a.pinned ? `📌 ${t("aliases.pin")} · ` : ""}
                  {t("common.created", { at: relativeTime(a.createdAt) })}
                </div>
              </div>
              <div className="row wrap" style={{ justifyContent: "flex-end" }}>
                <CopyButton text={a.address} label={t("common.copyAddress")} />
                <button type="button" className="small" onClick={() => patch({ pinned: !a.pinned })}>
                  {t(a.pinned ? "aliases.unpin" : "aliases.pin")}
                </button>
                <button type="button" className="small" onClick={() => patch({ archived: !a.archived })}>
                  {t(a.archived ? "aliases.unarchive" : "aliases.archive")}
                </button>
                <button type="button" className="small" onClick={() => navigate(`/inbox?alias=${a.id}`)}>
                  {t("alias.openInbox")}
                </button>
                <button
                  type="button"
                  className="small"
                  title={t("alias.muteHint")}
                  onClick={() => void toggleMute(a.id, notificationsMuted)}
                >
                  {t(notificationsMuted ? "alias.unmute" : "alias.mute")}
                </button>
              </div>
            </div>
          </div>

          <div className="grid mt" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))" }}>
            <Stat label={t("alias.statMessages")} value={String(stats.messages)} />
            <Stat label={t("alias.statUnread")} value={String(stats.unread)} />
            <Stat label={t("alias.statFirst")} value={stats.firstReceivedAt ? fullTime(stats.firstReceivedAt) : t("common.dash")} />
            <Stat label={t("alias.statLast")} value={stats.lastReceivedAt ? relativeTime(stats.lastReceivedAt) : t("common.dash")} />
          </div>

          <PortalLinks aliasId={a.id} />

          <div className="mt">
            <h2>
              <label htmlFor={`${fieldId}-notes`}>{t("alias.notes")}</label>
            </h2>
            <textarea
              id={`${fieldId}-notes`}
              className="search"
              rows={3}
              style={{ width: "100%", resize: "vertical" }}
              placeholder={t("alias.notesPlaceholder")}
              value={notes}
              maxLength={1000}
              onChange={(e) => {
                setNotes(e.target.value);
                setDirty(true);
              }}
            />
          </div>

          <div className="mt">
            <h2>
              <label htmlFor={`${fieldId}-label`}>{t("alias.label")}</label>
            </h2>
            <input
              id={`${fieldId}-label`}
              className="search"
              value={label}
              maxLength={120}
              placeholder={t("alias.labelPlaceholder")}
              onChange={(e) => {
                setLabel(e.target.value);
                setDirty(true);
              }}
            />
          </div>

          <div className="mt">
            <h2>
              <label htmlFor={`${fieldId}-signature`}>{t("alias.signature")}</label>
            </h2>
            <textarea
              id={`${fieldId}-signature`}
              className="search mono"
              rows={4}
              style={{ width: "100%", resize: "vertical" }}
              placeholder={t("alias.signaturePlaceholder")}
              value={signatureHtml}
              maxLength={4000}
              onChange={(e) => {
                setSignatureHtml(e.target.value);
                setDirty(true);
              }}
            />
            <div className="field-hint">{t("alias.signatureHint")}</div>
          </div>

          <div className="row-end mt">
            <button type="button" className="primary" disabled={!dirty || saving} onClick={() => void save()}>
              {saving ? t("common.working") : t("common.save")}
            </button>
          </div>

          <div className="mt">
            <h2>{t("alias.senders")}</h2>
            {stats.senders.length === 0 ? (
              <p className="muted">{t("alias.noSenders")}</p>
            ) : (
              <div className="stack">
                {stats.senders.map((s) => (
                  <div key={s.name} className="row spread" style={{ borderBottom: "1px solid var(--border)", paddingBottom: 6 }}>
                    <span className="mono" style={{ fontSize: 13, wordBreak: "break-all" }}>
                      {s.name}
                    </span>
                    <span className="faint" style={{ fontSize: 12 }}>
                      {s.count}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
