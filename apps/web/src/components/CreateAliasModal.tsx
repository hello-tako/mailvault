import { useEffect, useId, useMemo, useState } from "react";
import { api, ApiClientError } from "../lib/api";
import { LocalPartMode, MailStatus, localPartProblem, normalizeLocalPartInput } from "@mailvault/shared/constants";
import type { Alias, CreateAliasInput, Domain } from "@mailvault/shared";
import { navigate } from "../lib/router";
import { useAsync } from "../lib/useAsync";
import { localPartPhrases, t } from "../lib/i18n";
import { CopyButton, ErrorBanner, Loading, Modal } from "./ui";

function describeError(e: unknown): string {
  if (!(e instanceof ApiClientError)) return t("aliases.createFail");
  const details = e.details as Record<string, unknown> | undefined;
  const reasons = Object.values(details ?? {}).flatMap((v) => (Array.isArray(v) ? v.map(String) : []));
  return reasons.length ? reasons.join(" · ") : e.message;
}

function Preview({ local, domain }: { local: string; domain: string }) {
  const address = `${local}@${domain}`;
  return (
    <div className="row spread wrap" style={{ marginTop: 6, gap: 8 }}>
      <div className="muted" style={{ fontSize: 13 }}>
        {t("aliases.willCreate")} <span className="addr">{address}</span>
      </div>
      <CopyButton text={address} label={t("common.copyAddress")} small />
    </div>
  );
}

/**
 * Shared quick-create alias dialog used from the mailbox rail, mailbox switcher,
 * aliases page and Command Palette so daily alias creation never requires a detour
 * through the administration area.
 */
export function CreateAliasModal({
  onClose,
  onCreated,
  initialDomainId,
}: {
  onClose: () => void;
  onCreated: (alias: Alias, openInbox: boolean) => void;
  initialDomainId?: string;
}) {
  const { data: domains, loading: domainsLoading, error: domainsError } = useAsync(() => api.listDomains(), []);
  const ready = useMemo(() => (domains?.items ?? []).filter((d) => d.mailStatus === MailStatus.Ready), [domains]);
  const fieldId = useId();

  const [domainId, setDomainId] = useState(initialDomainId ?? "");
  const [mode, setMode] = useState<LocalPartMode>(LocalPartMode.ServiceRandom);
  const [service, setService] = useState("");
  const [localPart, setLocalPart] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (domainId && ready.some((d) => d.id === domainId)) return;
    if (ready[0]) setDomainId(ready[0].id);
  }, [ready, domainId]);

  const domain: Domain | undefined = ready.find((d) => d.id === domainId);
  const problem = mode === LocalPartMode.Custom && localPart.trim() ? localPartProblem(localPart, localPartPhrases()) : null;
  const missingName = mode === LocalPartMode.Custom && !localPart.trim();

  async function submit(e: React.FormEvent | null, openInbox = false) {
    e?.preventDefault();
    if (busy || !domainId) return;
    setBusy(true);
    setErr(null);
    const base = { domainId, label: label.trim() || null };
    const input: CreateAliasInput =
      mode === LocalPartMode.Custom
        ? { ...base, mode: LocalPartMode.Custom, localPart }
        : mode === LocalPartMode.ServiceRandom
          ? { ...base, mode: LocalPartMode.ServiceRandom, service: service.trim() }
          : { ...base, mode: LocalPartMode.Random };
    try {
      const created = await api.createAlias(input);
      window.dispatchEvent(new Event("mailvault:counters-changed"));
      onCreated(created, openInbox);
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
          <div className="muted" style={{ marginBottom: 14 }}>
            {t("aliases.noReadyDomain")}
          </div>
          <button
            type="button"
            className="primary"
            onClick={() => (onClose(), navigate("/console/domains"))}
          >
            {t("aliases.goToDomains")}
          </button>
        </>
      ) : (
        <form onSubmit={(e) => void submit(e, false)} className="stack">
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
            <input
              id={`${fieldId}-label`}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={t("aliases.labelExample")}
              maxLength={120}
            />
          </div>
          <div className="field">
            <label id={`${fieldId}-type`}>{t("aliases.type")}</label>
            <div className="tabs" role="tablist" aria-labelledby={`${fieldId}-type`}>
              <button
                type="button"
                role="tab"
                aria-selected={mode === LocalPartMode.ServiceRandom}
                className={mode === LocalPartMode.ServiceRandom ? "active" : ""}
                onClick={() => setMode(LocalPartMode.ServiceRandom)}
              >
                {t("aliases.typeService")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === LocalPartMode.Random}
                className={mode === LocalPartMode.Random ? "active" : ""}
                onClick={() => setMode(LocalPartMode.Random)}
              >
                {t("aliases.typeRandom")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === LocalPartMode.Custom}
                className={mode === LocalPartMode.Custom ? "active" : ""}
                onClick={() => setMode(LocalPartMode.Custom)}
              >
                {t("aliases.typeCustom")}
              </button>
            </div>
          </div>
          {mode === LocalPartMode.ServiceRandom && (
            <div className="field">
              <label htmlFor={`${fieldId}-service`}>{t("aliases.serviceName")}</label>
              <input
                id={`${fieldId}-service`}
                value={service}
                onChange={(e) => setService(e.target.value)}
                placeholder="github"
              />
              {domain && (
                <Preview
                  local={service ? `${service.replace(/[^a-zA-Z0-9._-]+/g, "-").toLowerCase()}-…` : "service-…"}
                  domain={domain.name}
                />
              )}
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
              {problem && (
                <div className="field-problem" id={`${fieldId}-local-part-problem`} role="alert">
                  {problem}
                </div>
              )}
              {domain && <Preview local={normalizeLocalPartInput(localPart) || "…"} domain={domain.name} />}
            </div>
          )}
          <div className="row-end wrap" style={{ marginTop: 8, gap: 8 }}>
            <button type="button" onClick={onClose}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || !domainId || !!problem || missingName}
              onClick={() => void submit(null, true)}
            >
              {busy ? t("aliases.creating") : t("aliases.createAndOpen")}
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
