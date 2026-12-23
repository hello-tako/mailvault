import { useEffect, useId, useRef, useState } from "react";
import { api, ApiClientError, ALIASES_EXPORT_HREF } from "../lib/api";
import type { Alias, ImportAliasesInput, UpdateAliasInput } from "@mailvault/shared";
import { navigate } from "../lib/router";
import { withStepUp } from "../lib/passkeys";
import { useAsync } from "../lib/useAsync";
import { relativeTime } from "../lib/format";
import { t } from "../lib/i18n";
import { ConfirmDialog, CopyButton, EmptyState, ErrorBanner, Menu, Row, SkeletonList, useOpenRow } from "../components/ui";
import { CreateAliasModal } from "../components/CreateAliasModal";
import { AddressReuseCard, RulesCard } from "../components/RulesCard";

export function Aliases({ openNew }: { openNew: boolean }) {
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [view, setView] = useState<"active" | "archived" | "all">("active");
  const { data, error, loading, reload } = useAsync(
    () => api.listAliases(debouncedQ || undefined, view),
    [debouncedQ, view],
  );
  const [showNew, setShowNew] = useState(openNew);
  const [deleting, setDeleting] = useState<Alias | null>(null);
  const [purge, setPurge] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const folded = useOpenRow();
  const importFile = useRef<HTMLInputElement>(null);
  const purgeId = useId();

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(q.trim()), 220);
    return () => clearTimeout(timer);
  }, [q]);

  useEffect(() => {
    if (openNew) {
      setShowNew(true);
      navigate("/aliases", true);
    }
  }, [openNew]);

  function openDelete(a: Alias) {
    setDeleting(a);
    setPurge(false);
    setDeleteError(null);
  }

  function closeDelete() {
    setDeleting(null);
    setPurge(false);
    setDeleteError(null);
  }

  /** Accepts what Export writes (`{aliases: [...]}`) or a bare array of the same rows. */
  async function importFromFile(file: File) {
    setNotice(null);
    try {
      const parsed = JSON.parse(await file.text()) as { aliases?: unknown } | unknown[];
      const rows = Array.isArray(parsed) ? parsed : parsed.aliases;
      if (!Array.isArray(rows) || rows.length === 0) throw new Error(t("aliases.importEmpty"));
      const result = await api.importAliases({ aliases: rows as ImportAliasesInput["aliases"] });
      setNotice({
        tone: "ok",
        text: t("aliases.importReport", { created: result.created, skipped: result.skipped, invalid: result.invalid.length }),
      });
      reload();
    } catch (e) {
      setNotice({
        tone: "error",
        text: e instanceof ApiClientError || e instanceof Error ? e.message : t("common.updateFail"),
      });
    }
  }

  async function toggleStatus(a: Alias) {
    setNotice(null);
    try {
      if (a.status === "ACTIVE") await api.disableAlias(a.id);
      else await api.enableAlias(a.id);
      folded.close();
      reload();
    } catch (e) {
      setNotice({
        tone: "error",
        text: e instanceof ApiClientError ? e.message : t("common.updateFail"),
      });
    }
  }

  async function patch(a: Alias, changes: UpdateAliasInput) {
    setNotice(null);
    try {
      await api.updateAlias(a.id, changes);
      folded.close();
      reload();
    } catch (e) {
      setNotice({
        tone: "error",
        text: e instanceof ApiClientError ? e.message : t("common.updateFail"),
      });
    }
  }

  async function confirmDelete() {
    if (!deleting || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await withStepUp(() => api.deleteAlias(deleting.id, purge));
      const wasPurge = purge;
      closeDelete();
      setNotice({ tone: "ok", text: wasPurge ? t("aliases.deletedPurged") : t("aliases.deleted") });
      reload();
    } catch (e) {
      setDeleteError(e instanceof ApiClientError ? e.message : t("common.deleteFail"));
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>{t("aliases.title")}</h1>
          <p>{t("aliases.subtitle")}</p>
        </div>
        <div className="actions">
          <button type="button" className="small ghost" onClick={() => (window.location.href = ALIASES_EXPORT_HREF)}>
            {t("aliases.export")}
          </button>
          <button type="button" className="small ghost" onClick={() => importFile.current?.click()}>
            {t("aliases.import")}
          </button>
          {/* Hidden until chosen: an import is a file pick, not a text field. */}
          <input
            ref={importFile}
            type="file"
            accept="application/json,.json"
            aria-label={t("aliases.import")}
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void importFromFile(file);
            }}
          />
          <button type="button" className="primary" onClick={() => setShowNew(true)}>
            {t("dash.newAlias")}
          </button>
        </div>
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

      <div className="toolbar">
        <input
          className="search"
          type="search"
          aria-label={t("aliases.search")}
          placeholder={t("aliases.search")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <div className="tabs" role="tablist">
          {(["active", "archived", "all"] as const).map((v) => (
            <button key={v} type="button" role="tab" aria-selected={view === v} className={view === v ? "active" : ""} onClick={() => setView(v)}>
              {t(v === "active" ? "aliases.active" : v === "archived" ? "aliases.archived" : "aliases.all")}
            </button>
          ))}
        </div>
      </div>

      {loading && !data && <SkeletonList rows={4} />}
      {data && data.items.length > 0 && (
        <div className="list-stat-strip">
          <span className="pill accent">{t("aliases.active")}: {data.items.filter((a) => a.status === "ACTIVE").length}</span>
          <span className="pill neutral">{t("aliases.archived")}: {data.items.filter((a) => a.archived).length}</span>
          <span className="pill neutral">{t("aliases.all")}: {data.items.length}</span>
        </div>
      )}

      {data && data.items.length === 0 && (
        <Empty q={debouncedQ} onCreate={() => setShowNew(true)} />
      )}

      {data && data.items.length > 0 && (
        <div className="card card--flush">
          {data.items.map((a) => (
            <Row
              key={a.id}
              id={a.id}
              open={folded.open === a.id}
              onToggle={folded.toggle}
              summary={
                <>
                  <div className="entity-title">
                    <div className="entity-name">
                      {a.pinned ? "📌 " : null}
                      {a.label || <span className="muted">{t("aliases.noLabel")}</span>}
                    </div>
                    <span className={`pill ${a.status === "ACTIVE" ? "ready" : "neutral"}`}>
                      {t(a.status === "ACTIVE" ? "aliases.active" : "status.disabled")}
                    </span>
                  </div>
                  <div className="addr entity-addr">{a.address}</div>
                  {a.notes ? (
                    <div className="entity-note" title={a.notes}>
                      {a.notes}
                    </div>
                  ) : null}
                  <div className="entity-facts">
                    <span>{t("common.nMessages", { n: a.messageCount ?? 0 })}</span>
                    <span>{a.unreadCount ? t("common.nUnread", { n: a.unreadCount }) : t("common.allRead")}</span>
                    <span>{t("common.created", { at: relativeTime(a.createdAt) })}</span>
                    {a.archived ? <span>{t("aliases.archived")}</span> : null}
                  </div>
                </>
              }
              actions={
                <>
                  <CopyButton text={a.address} label={t("common.copyAddress")} />
                  <button type="button" className="small" onClick={() => navigate(`/inbox?alias=${a.id}`)}>
                    {t("aliases.mailHere")}
                  </button>
                  <button type="button" className="small" onClick={() => void toggleStatus(a)}>
                    {t(a.status === "ACTIVE" ? "aliases.disable" : "aliases.enable")}
                  </button>
                  <Menu
                    small
                    items={[
                      { label: t("aliases.openDetails"), onSelect: () => navigate(`/aliases/${a.id}`) },
                      { label: t(a.pinned ? "aliases.unpin" : "aliases.pin"), onSelect: () => void patch(a, { pinned: !a.pinned }) },
                      { label: t(a.archived ? "aliases.unarchive" : "aliases.archive"), onSelect: () => void patch(a, { archived: !a.archived }) },
                      { label: t("common.delete"), danger: true, onSelect: () => openDelete(a) },
                    ]}
                  />
                </>
              }
            />
          ))}
        </div>
      )}

      <RulesCard />
      <AddressReuseCard />

      {showNew && (
        <CreateAliasModal
          onClose={() => setShowNew(false)}
          onCreated={(created, openInbox) => {
            reload();
            if (openInbox) navigate(`/inbox?alias=${created.id}`);
          }}
        />
      )}

      {deleting && (
        <ConfirmDialog
          title={t("aliases.deleteTitle")}
          confirmLabel={t(purge ? "aliases.deleteConfirmPurge" : "aliases.deleteConfirm")}
          description={
            <>
              <div style={{ marginBottom: 10 }}>
                {t("aliases.deleteBody", { address: deleting.address })}
              </div>
              <label htmlFor={purgeId} className="row" style={{ cursor: "pointer" }}>
                <input
                  id={purgeId}
                  type="checkbox"
                  style={{ width: "auto" }}
                  checked={purge}
                  onChange={(e) => setPurge(e.target.checked)}
                />
                {t("aliases.purgeChoice")}
              </label>
              {purge && (
                <div className="banner error" style={{ marginTop: 10, marginBottom: 0 }}>
                  {t("aliases.purgeWarning", { n: deleting.messageCount ?? 0 })}
                </div>
              )}
              {deleteError && (
                <div style={{ marginTop: 10 }}>
                  <ErrorBanner message={deleteError} />
                </div>
              )}
            </>
          }
          onConfirm={() => void confirmDelete()}
          onClose={closeDelete}
        />
      )}
    </div>
  );
}

function Empty({ q, onCreate }: { q: string; onCreate: () => void }) {
  return (
    <EmptyState
      art={q ? "search" : "alias"}
      title={t(q ? "aliases.emptySearch" : "aliases.emptyTitle")}
      hint={t(q ? "aliases.emptySearchHint" : "aliases.emptyHint")}
      action={
        q ? null : (
          <button type="button" className="primary" onClick={onCreate}>
            {t("dash.newAlias")}
          </button>
        )
      }
    />
  );
}
