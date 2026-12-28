import { useEffect, useId, useState } from "react";
import { api, ApiClientError } from "../lib/api";
import { Link, navigate } from "../lib/router";
import { useAsync } from "../lib/useAsync";
import { fullTime, relativeTime } from "../lib/format";
import { t } from "../lib/i18n";
import { Chip, CopyButton, EmptyState, ErrorBanner, Kpi, Loading, SectionCard } from "../components/ui";
import { PortalLinks } from "../components/PortalLinks";
import { AliasFirewallCard } from "../components/AliasFirewallCard";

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
      <Link to="/settings/addresses" className="back-link">
        {t("alias.back")}
      </Link>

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
          <section className="card alias-hero">
            <div className="alias-hero-text">
              <div className="row wrap g-8 mb-4">
                <Chip tone={a.status === "ACTIVE" ? "mint" : "plain"}>
                  {t(a.status === "ACTIVE" ? "alias.receiving" : "alias.notReceiving")}
                </Chip>
                {a.pinned ? <Chip tone="lemon">{t("aliases.pin")}</Chip> : null}
                {a.archived ? <Chip tone="plain">{t("aliases.archived")}</Chip> : null}
              </div>
              <h1 className="break-all">
                {a.pinned ? "📌 " : null}
                {a.label || t("aliases.noLabel")}
              </h1>
              <div className="addr alias-hero-addr">{a.address}</div>
              <div className="faint t-xs mt-6">
                {a.domainName} / {t("common.created", { at: relativeTime(a.createdAt) })}
              </div>
            </div>
            <div className="alias-hero-actions">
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
          </section>

          <div className="alias-kpis">
            <Kpi tone="lemon" label={t("alias.statMessages")} value={String(stats.messages)} />
            <Kpi label={t("alias.statUnread")} value={String(stats.unread)} />
            <Kpi
              label={t("alias.statFirst")}
              value={<span className="kpi-value--sm">{stats.firstReceivedAt ? fullTime(stats.firstReceivedAt) : t("common.dash")}</span>}
            />
            <Kpi
              label={t("alias.statLast")}
              value={<span className="kpi-value--sm">{stats.lastReceivedAt ? relativeTime(stats.lastReceivedAt) : t("common.dash")}</span>}
            />
          </div>

          <AliasFirewallCard aliasId={a.id} onChanged={reload} />

          <PortalLinks aliasId={a.id} />

          <SectionCard title={t("alias.notes")} titleId={`${fieldId}-edit-title`}>
            <div className="form-grid">
              <div className="field">
                <label htmlFor={`${fieldId}-label`}>{t("alias.label")}</label>
                <input
                  id={`${fieldId}-label`}
                  value={label}
                  maxLength={120}
                  placeholder={t("alias.labelPlaceholder")}
                  onChange={(e) => {
                    setLabel(e.target.value);
                    setDirty(true);
                  }}
                />
              </div>
              <div className="field span-2">
                <label htmlFor={`${fieldId}-notes`}>{t("alias.notes")}</label>
                <textarea
                  id={`${fieldId}-notes`}
                  className="w-full resize-v"
                  rows={3}
                  placeholder={t("alias.notesPlaceholder")}
                  value={notes}
                  maxLength={1000}
                  onChange={(e) => {
                    setNotes(e.target.value);
                    setDirty(true);
                  }}
                />
              </div>
              <div className="field span-2">
                <label htmlFor={`${fieldId}-signature`}>{t("alias.signature")}</label>
                <textarea
                  id={`${fieldId}-signature`}
                  className="mono w-full resize-v"
                  rows={4}
                  placeholder={t("alias.signaturePlaceholder")}
                  value={signatureHtml}
                  maxLength={4000}
                  aria-describedby={`${fieldId}-signature-hint`}
                  onChange={(e) => {
                    setSignatureHtml(e.target.value);
                    setDirty(true);
                  }}
                />
                <div className="field-hint" id={`${fieldId}-signature-hint`}>
                  {t("alias.signatureHint")}
                </div>
              </div>
            </div>
            <div className="card-foot">
              <button type="button" className="primary" disabled={!dirty || saving} onClick={() => void save()}>
                {saving ? t("common.working") : t("common.save")}
              </button>
            </div>
          </SectionCard>

          <SectionCard title={t("alias.senders")} flush>
            {stats.senders.length === 0 ? (
              <EmptyState art="alias" title={t("alias.noSenders")} />
            ) : (
              <div className="table-wrap table-wrap--bare">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">{t("alias.senders")}</th>
                      <th scope="col" className="num">{t("alias.statMessages")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.senders.map((s) => (
                      <tr key={s.name}>
                        <td className="mono break-all">{s.name}</td>
                        <td className="num mono">{s.count}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </SectionCard>
        </>
      )}
    </div>
  );
}
