import { useState } from "react";
import type { FirewallBurnResult } from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { t } from "../lib/i18n";
import { navigate } from "../lib/router";
import { CopyButton, ErrorBanner, Modal } from "./ui";

/**
 * "Đốt & thay" — one tap: the alias stops receiving (refused at SMTP, the sender gets a
 * bounce) and a new address takes its place with the same label and rightful senders.
 * Nothing is deleted; the old alias's mail stays, and the burn can be undone from its page.
 * After the burn the dialog shows the new address and the sites still holding the old one.
 */
export function BurnAliasDialog({
  aliasId,
  address,
  onClose,
  onBurned,
}: {
  aliasId: string;
  address: string;
  onClose: () => void;
  onBurned?: (res: FirewallBurnResult) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<FirewallBurnResult | null>(null);
  const [updated, setUpdated] = useState<Record<string, boolean>>({});

  async function burn() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.firewallBurn(aliasId);
      setDone(res);
      onBurned?.(res);
    } catch (e) {
      setError(e instanceof ApiClientError ? e.message : t("fw.burnFailed"));
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    const left = done.sitesToUpdate.filter((s) => !updated[s]).length;
    return (
      <Modal title={t("fw.burnedTitle")} onClose={onClose}>
        <div className="stack">
          <p className="muted t-sm">{t("fw.burnedLead", { old: done.burned.address })}</p>
          <div className="fw-newaddr">
            <span className="fw-newaddr-label">{t("fw.newAddress")}</span>
            <code className="fw-newaddr-value">{done.replacement.address}</code>
            <CopyButton text={done.replacement.address} label={t("common.copyAddress")} />
          </div>
          {done.sitesToUpdate.length > 0 ? (
            <div>
              <div className="fw-sites-head">
                <span>{t("fw.sitesToUpdate")}</span>
                <span className="faint">
                  {left === 0 ? t("fw.sitesAllDone") : t("fw.sitesLeft", { n: left })}
                </span>
              </div>
              <ul className="fw-sites">
                {done.sitesToUpdate.map((site) => (
                  <li key={site}>
                    <label>
                      <input
                        type="checkbox"
                        checked={Boolean(updated[site])}
                        onChange={(e) => setUpdated((prev) => ({ ...prev, [site]: e.target.checked }))}
                      />
                      <span className="mono">{site}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="faint t-xs">{t("fw.sitesUnknown")}</p>
          )}
          {done.held > 0 ? <p className="faint t-xs">{t("fw.burnedHeld", { n: done.held })}</p> : null}
          <div className="row-end">
            <button type="button" onClick={() => navigate(`/settings/addresses/${encodeURIComponent(done.replacement.id)}`)}>
              {t("fw.openNew")}
            </button>
            <button type="button" className="primary" onClick={onClose}>
              {t("fw.done")}
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title={t("fw.burnTitle")} onClose={onClose}>
      <div className="stack">
        <p className="t-sm">
          <code className="mono">{address}</code>
        </p>
        <ul className="fw-burn-points">
          <li>{t("fw.burnPoint1")}</li>
          <li>{t("fw.burnPoint2")}</li>
          <li>{t("fw.burnPoint3")}</li>
        </ul>
        {error ? <ErrorBanner message={error} /> : null}
        <div className="row-end">
          <button type="button" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </button>
          <button type="button" className="danger" onClick={() => void burn()} disabled={busy}>
            {busy ? t("common.working") : t("fw.burnConfirm")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
