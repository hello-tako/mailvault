import { useId, useState } from "react";
import type { Alias } from "@mailvault/shared";
import { api, ApiClientError } from "../../lib/api";
import { t } from "../../lib/i18n";
import { Link } from "../../lib/router";
import { useAsync } from "../../lib/useAsync";
import { ErrorBanner, Loading, PageHeader, SectionCard } from "../../components/ui";

/**
 * Settings › Personal › Compose & signatures. A signature belongs to the address that sends
 * it, so this page lists the addresses and edits each one's signature in place — the same
 * field the address's own page has, without having to know which address to open first.
 */
export function ComposeSettings() {
  const { data, error, loading, reload } = useAsync(() => api.listAliases(undefined, "active"), []);
  const items = data?.items ?? [];

  return (
    <div className="page page--narrow stack g-16">
      <PageHeader title={t("stg.compose")} lede={t("stg.composeDesc")} />
      {error ? <ErrorBanner message={error} /> : null}
      <SectionCard title={t("stg.signaturesTitle")} description={t("alias.signatureHint")} flush>
        {loading && !data ? <Loading /> : null}
        {data && items.length === 0 ? <p className="muted p-16 m-0">{t("stg.noAddresses")}</p> : null}
        <ul className="sig-list">
          {items.map((a) => (
            <SignatureRow key={a.id} alias={a} onSaved={reload} />
          ))}
        </ul>
      </SectionCard>
    </div>
  );
}

function SignatureRow({ alias, onSaved }: { alias: Alias; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(alias.signatureHtml ?? "");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const fieldId = useId();
  const has = Boolean(alias.signatureHtml?.trim());

  async function save() {
    setSaving(true);
    setErr(null);
    try {
      await api.updateAlias(alias.id, { signatureHtml: draft.trim() || null });
      setEditing(false);
      onSaved();
    } catch (e) {
      setErr(e instanceof ApiClientError ? e.message : t("common.saveFail"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <li className="sig-row">
      <div className="sig-row-head">
        <div className="sig-row-who">
          <Link to={`/settings/addresses/${alias.id}`} className="mono sig-row-addr">
            {alias.address}
          </Link>
          <span className={`sig-row-state${has ? " is-set" : ""}`}>
            {has ? t("stg.hasSignature") : t("stg.noSignature")}
          </span>
        </div>
        {!editing ? (
          <button
            type="button"
            className="small"
            onClick={() => {
              setDraft(alias.signatureHtml ?? "");
              setEditing(true);
            }}
          >
            {t("stg.editSignature")}
          </button>
        ) : null}
      </div>
      {editing ? (
        <div className="stack g-8 mt-8">
          <label htmlFor={`${fieldId}-sig`} className="sr-only">
            {t("alias.signature")}
          </label>
          <textarea
            id={`${fieldId}-sig`}
            className="mono w-full"
            rows={4}
            placeholder={t("alias.signaturePlaceholder")}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          {err ? <ErrorBanner message={err} /> : null}
          <div className="row-end g-8">
            <button type="button" className="ghost small" disabled={saving} onClick={() => setEditing(false)}>
              {t("common.cancel")}
            </button>
            <button type="button" className="primary small" disabled={saving} onClick={() => void save()}>
              {saving ? t("common.working") : t("common.save")}
            </button>
          </div>
        </div>
      ) : null}
    </li>
  );
}
