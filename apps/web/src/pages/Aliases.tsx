import { useEffect, useId, useMemo, useRef, useState } from "react";
import { api, ApiClientError, ALIASES_EXPORT_HREF } from "../lib/api";
import { LocalPartMode, MailStatus, localPartProblem, normalizeLocalPartInput } from "@mailvault/shared/constants";
import type { Alias, AliasFirewallSummary, CreateAliasInput, Domain, ImportAliasesInput, UpdateAliasInput } from "@mailvault/shared";
import { navigate } from "../lib/router";
import { withStepUp } from "../lib/passkeys";
import { useAsync } from "../lib/useAsync";
import { relativeTime } from "../lib/format";
import { localPartPhrases, t } from "../lib/i18n";
import { ConfirmDialog, CopyButton, EmptyState, ErrorBanner, Loading, Menu, Modal, PageHeader, Row, SkeletonList, useOpenRow } from "../components/ui";
import { AddressReuseCard } from "../components/RulesCard";

/** The alias's firewall in a few words: burned, leaking, or who it is for. */
function FirewallFact({ f }: { f: AliasFirewallSummary | undefined }) {
  if (!f) return null;
  if (f.state === "burned") return <span className="fw-fact">{t("fw.burnedChip")}</span>;
  if (f.score.leaks > 0) {
    return (
      <span className="fw-fact" data-level={f.score.level} title={t("fw.scoreLabel", { score: f.score.score ?? "—" })}>
        {t("fw.factLeaks", { n: f.score.leaks })}
      </span>
    );
  }
  const owner = f.madeFor ?? f.owners[0];
  return owner ? <span className="fw-fact">{t("fw.factFor", { site: owner })}</span> : null;
}

function describeError(e: unknown): string {
  if (!(e instanceof ApiClientError)) return t("aliases.createFail");
  // The API already says which rule failed and why; showing only `message` gave the owner
  // "Validation failed" with nothing to act on.
  const details = e.details as Record<string, unknown> | undefined;
  const reasons = Object.values(details ?? {}).flatMap((v) => (Array.isArray(v) ? v.map(String) : []));
  return reasons.length ? reasons.join(" · ") : e.message;
}

function CreateAliasModal({ onClose, onCreated }: { onClose: () => void; onCreated: (a: Alias) => void }) {
  const { data: domains, loading: domainsLoading, error: domainsError } = useAsync(() => api.listDomains(), []);
  const ready = useMemo(() => (domains?.items ?? []).filter((d) => d.mailStatus === MailStatus.Ready), [domains]);
  const fieldId = useId();

  const [domainId, setDomainId] = useState("");
  const [mode, setMode] = useState<LocalPartMode>(LocalPartMode.ServiceRandom);
  const [service, setService] = useState("");
  const [localPart, setLocalPart] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!domainId && ready[0]) setDomainId(ready[0].id);
  }, [ready, domainId]);

  const domain: Domain | undefined = ready.find((d) => d.id === domainId);
  const problem = mode === LocalPartMode.Custom && localPart.trim() ? localPartProblem(localPart, localPartPhrases()) : null;
  const missingName = mode === LocalPartMode.Custom && !localPart.trim();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const base = { domainId, label: label.trim() || null };
    // Sent as typed: the API normalizes, so what the owner sees in the preview is exactly
    // what the server will store.
    const input: CreateAliasInput =
      mode === LocalPartMode.Custom
        ? { ...base, mode: LocalPartMode.Custom, localPart }
        : mode === LocalPartMode.ServiceRandom
          ? { ...base, mode: LocalPartMode.ServiceRandom, service: service.trim() }
          : { ...base, mode: LocalPartMode.Random };
    try {
      const created = await api.createAlias(input);
      onCreated(created);
      onClose();
    } catch (e2) {
      setErr(describeError(e2));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={t("aliases.createTitle")} onClose={onClose}>
      {domainsLoading && !domains ? (
        <Loading />
      ) : domainsError && !domains ? (
        <ErrorBanner message={domainsError} />
      ) : ready.length === 0 ? (
        <>
          <div className="muted mb-14">
            {t("aliases.noReadyDomain")}
          </div>
          <button type="button" className="primary" onClick={() => (onClose(), navigate("/settings/domains"))}>
            {t("aliases.goToDomains")}
          </button>
        </>
      ) : (
        <form onSubmit={submit} className="stack">
          {err && <ErrorBanner message={err} />}
          <div className="field">
            <label htmlFor={`${fieldId}-domain`}>{t("aliases.domain")}</label>
            <select id={`${fieldId}-domain`} value={domainId} onChange={(e) => setDomainId(e.target.value)}>
              {ready.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${fieldId}-label`}>{t("aliases.label")}</label>
            <input id={`${fieldId}-label`} value={label} onChange={(e) => setLabel(e.target.value)} placeholder={t("aliases.labelExample")} maxLength={120} />
          </div>
          <div className="field">
            <label id={`${fieldId}-type`}>{t("aliases.type")}</label>
            <div className="tabs" role="tablist" aria-labelledby={`${fieldId}-type`}>
              <button type="button" role="tab" aria-selected={mode === LocalPartMode.ServiceRandom} className={mode === LocalPartMode.ServiceRandom ? "active" : ""} onClick={() => setMode(LocalPartMode.ServiceRandom)}>
                {t("aliases.typeService")}
              </button>
              <button type="button" role="tab" aria-selected={mode === LocalPartMode.Random} className={mode === LocalPartMode.Random ? "active" : ""} onClick={() => setMode(LocalPartMode.Random)}>
                {t("aliases.typeRandom")}
              </button>
              <button type="button" role="tab" aria-selected={mode === LocalPartMode.Custom} className={mode === LocalPartMode.Custom ? "active" : ""} onClick={() => setMode(LocalPartMode.Custom)}>
                {t("aliases.typeCustom")}
              </button>
            </div>
          </div>
          {mode === LocalPartMode.ServiceRandom && (
            <div className="field">
              <label htmlFor={`${fieldId}-service`}>{t("aliases.serviceName")}</label>
              <input id={`${fieldId}-service`} value={service} onChange={(e) => setService(e.target.value)} placeholder="github" />
              {domain && <Preview local={service ? `${service.replace(/[^a-zA-Z0-9._-]+/g, "-").toLowerCase()}-…` : "service-…"} domain={domain.name} />}
            </div>
          )}
          {mode === LocalPartMode.Random && domain && <Preview local="x7k29p" domain={domain.name} />}
          {mode === LocalPartMode.Custom && (
            <div className="field">
              <label htmlFor={`${fieldId}-local-part`}>{t("aliases.customName")}</label>
              <input
                id={`${fieldId}-local-part`}
                value={localPart}
                onChange={(e) => setLocalPart(e.target.value)}
                placeholder="github03"
                maxLength={64}
                aria-invalid={!!problem}
                aria-describedby={problem ? `${fieldId}-local-part-problem` : undefined}
              />
              {/* The reason appears while typing, not after a failed submit, and the preview
                  shows the address the server will actually store (`Tung` → `tung`). */}
              {problem && (
                <div className="field-problem" id={`${fieldId}-local-part-problem`} role="alert">
                  {problem}
                </div>
              )}
              {domain && <Preview local={normalizeLocalPartInput(localPart) || "…"} domain={domain.name} />}
            </div>
          )}
          <div className="row-end mt-8">
            <button type="button" onClick={onClose}>
              {t("common.cancel")}
            </button>
            <button type="submit" className="primary" disabled={busy || !domainId || !!problem || missingName}>
              {busy ? t("aliases.creating") : t("aliases.createSubmit")}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}

function Preview({ local, domain }: { local: string; domain: string }) {
  return (
    <div className="muted mt-6 t-sm">
      {t("aliases.willCreate")} <span className="addr">{local}@{domain}</span>
    </div>
  );
}

export function Aliases({ openNew }: { openNew: boolean }) {
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [view, setView] = useState<"active" | "archived" | "all">("active");
  const { data, error, loading, reload } = useAsync(
    () => api.listAliases(debouncedQ || undefined, view),
    [debouncedQ, view],
  );
  // Alias Firewall: one quiet fact per alias (made for, leaks, burned) — never blocks the list.
  const { data: firewall } = useAsync(() => api.firewallSummaries().catch(() => ({ items: [] })), [data]);
  const fwBy = useMemo(() => new Map((firewall?.items ?? []).map((f) => [f.aliasId, f])), [firewall]);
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
      navigate("/settings/addresses", true);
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
      <PageHeader
        title={t("aliases.title")}
        lede={t("console.tileAliasesDesc")}
        actions={
        <>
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
        </>
        }
      />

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
                <div className="alias-row">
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
                    <FirewallFact f={fwBy.get(a.id)} />
                  </div>
                </div>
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
                      { label: t("aliases.openDetails"), onSelect: () => navigate(`/settings/addresses/${a.id}`) },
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

      <AddressReuseCard />

      {showNew && <CreateAliasModal onClose={() => setShowNew(false)} onCreated={() => reload()} />}

      {deleting && (
        <ConfirmDialog
          title={t("aliases.deleteTitle")}
          confirmLabel={t(purge ? "aliases.deleteConfirmPurge" : "aliases.deleteConfirm")}
          description={
            <>
              <div className="mb-10">
                {t("aliases.deleteBody", { address: deleting.address })}
              </div>
              <label htmlFor={purgeId} className="row cursor-pointer">
                <input className="w-auto"
                  id={purgeId}
                  type="checkbox"
                  checked={purge}
                  onChange={(e) => setPurge(e.target.checked)}
                />
                {t("aliases.purgeChoice")}
              </label>
              {purge && (
                <div className="banner error mt-10 mb-0">
                  {t("aliases.purgeWarning", { n: deleting.messageCount ?? 0 })}
                </div>
              )}
              {deleteError && (
                <div className="mt-10">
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
