import { useEffect, useState } from "react";
import type { MtaStsMode } from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { useAsync } from "../lib/useAsync";
import { lang, t } from "../lib/i18n";
import { generateE2eKeyPair, isPasskeyPrfSupported } from "../lib/pgp";
import { ConfirmDialog, CopyButton, ErrorBanner, Loading } from "./ui";

type RemoveTarget =
  | { kind: "jmap"; id: string; label: string }
  | { kind: "pgp"; id: string; label: string };

function downloadPublicKey(fingerprint: string, armored: string) {
  const blob = new Blob([armored], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `mailvault-e2e-${fingerprint.slice(0, 16).toLowerCase()}.asc`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/**
 * Phase 6: Open Ecosystem Control Panel — JMAP App Passwords & Desktop Bridge,
 * Domain Reputation Suite (MTA-STS, TLS-RPT, DMARC Aggregate XML), and OpenPGP E2E Keyring.
 */
export function EcosystemSuiteCard() {
  const tokens = useAsync(() => api.listJmapTokens(), []);
  const domains = useAsync(() => api.listDomains(), []);
  const pgpKeys = useAsync(() => api.listPgpKeys(), []);
  const dmarcReports = useAsync(() => api.listDmarcReports(), []);

  const [tokenLabel, setTokenLabel] = useState("Apple Mail / Bridge");
  const [freshToken, setFreshToken] = useState<string | null>(null);
  const [selectedDomainId, setSelectedDomainId] = useState("");
  const [mtaMode, setMtaMode] = useState<MtaStsMode>("testing");
  const [xmlDraft, setXmlDraft] = useState("");
  const [pgpPassphrase, setPgpPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [publishingDns, setPublishingDns] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<RemoveTarget | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const activeDomain =
    domains.data?.items.find((d) => d.id === selectedDomainId) ?? domains.data?.items[0] ?? null;
  const activeDomainId = activeDomain?.id || "";
  const reputation = useAsync(
    () => (activeDomainId ? api.getDomainReputation(activeDomainId) : Promise.resolve(null)),
    [activeDomainId],
  );

  useEffect(() => {
    const mode = reputation.data?.policy?.mtaStsMode;
    if (mode) setMtaMode(mode);
  }, [reputation.data?.policy?.mtaStsMode]);

  async function confirmRemove() {
    if (!removeTarget || busy) return;
    setBusy(true);
    setRemoveError(null);
    setErr(null);
    try {
      if (removeTarget.kind === "jmap") {
        await api.revokeJmapToken(removeTarget.id);
        tokens.reload();
      } else {
        await api.deletePgpKey(removeTarget.id);
        pgpKeys.reload();
      }
      setRemoveTarget(null);
      setRemoveError(null);
    } catch (e) {
      setRemoveError(e instanceof ApiClientError ? e.message : t("common.deleteFail"));
    } finally {
      setBusy(false);
    }
  }

  async function createToken() {
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      const res = await api.createJmapToken({ label: tokenLabel.trim() || "Desktop Mail" });
      setFreshToken(res.token);
      setNotice(t("eco.tokenCreated"));
      tokens.reload();
    } catch (e) {
      setErr(e instanceof ApiClientError ? e.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function updatePolicy() {
    if (!activeDomainId) return;
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      await api.updateDomainReputation(activeDomainId, { mtaStsMode: mtaMode });
      setNotice(t("common.saved"));
      reputation.reload();
    } catch (e) {
      setErr(e instanceof ApiClientError ? e.message : t("common.saveFail"));
    } finally {
      setBusy(false);
    }
  }

  async function publishDnsToCloudflare() {
    if (!activeDomain) return;
    setPublishingDns(true);
    setErr(null);
    setNotice(null);
    try {
      const res = await api.domainHeal(activeDomain.cloudflareZoneId);
      setNotice(
        res.repaired.length > 0
          ? t("eco.publishedDnsOk", {
              domain: activeDomain.name,
              items: res.repaired.join(", "),
            })
          : t("eco.publishedDnsClean", { domain: activeDomain.name }),
      );
      if (res.errors.length > 0) {
        setErr(res.errors.join("; "));
      }
      reputation.reload();
    } catch (e) {
      setErr(e instanceof ApiClientError ? e.message : t("common.error"));
    } finally {
      setPublishingDns(false);
    }
  }

  async function importDmarc() {
    if (!xmlDraft.trim()) return;
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      await api.importDmarcXml({ xml: xmlDraft.trim() });
      setXmlDraft("");
      setNotice(t("eco.dmarcImported"));
      dmarcReports.reload();
      reputation.reload();
    } catch (e) {
      setErr(e instanceof ApiClientError ? e.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function generatePgp() {
    if (pgpPassphrase.length < 8) {
      setErr(t("eco.pgpPassHint"));
      return;
    }
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      const pair = await generateE2eKeyPair(pgpPassphrase);
      await api.savePgpKey({
        label: "MailVault E2E (RSA-OAEP-2048)",
        fingerprint: pair.fingerprint,
        armoredPublicKey: pair.armoredPublicKey,
        encryptedPrivateKey: pair.encryptedPrivateKey,
        isPrimary: true,
      });
      setPgpPassphrase("");
      setNotice(t("eco.pgpGenerated"));
      pgpKeys.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  const bridgeCmd = freshToken
    ? `MAILVAULT_URL=${window.location.origin} MAILVAULT_JMAP_TOKEN=${freshToken} node scripts/bridge/mailvault-bridge.mjs`
    : "";

  return (
    <div className="card mt stack" style={{ gap: 16 }}>
      <h2 style={{ margin: 0 }}>{t("eco.cardTitle")}</h2>
      {notice ? <div className="banner ok" role="status">{notice}</div> : null}
      {err ? <ErrorBanner message={err} /> : null}

      {/* JMAP & Desktop Bridge */}
      <div className="stack" style={{ gap: 8 }}>
        <b>{t("eco.jmapTitle")}</b>
        <div className="muted" style={{ fontSize: 13 }}>
          {t("eco.jmapHint")}
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          <input
            className="search"
            aria-label={t("eco.jmapTitle")}
            value={tokenLabel}
            onChange={(e) => setTokenLabel(e.target.value)}
            placeholder="Apple Mail / Thunderbird"
            style={{ maxWidth: 220 }}
          />
          <button type="button" className="small primary" disabled={busy} onClick={() => void createToken()}>
            {t("eco.createToken")}
          </button>
        </div>
        {freshToken ? (
          <div
            className="banner ok stack"
            style={{ gap: 8, flexDirection: "column", alignItems: "stretch" }}
          >
            <div className="row spread wrap" style={{ gap: 8 }}>
              <div className="mono" style={{ fontSize: 12, wordBreak: "break-all", flex: 1 }}>
                {freshToken}
              </div>
              <CopyButton text={freshToken} small />
            </div>
            <div className="row spread wrap" style={{ gap: 8 }}>
              <div className="mono faint" style={{ fontSize: 11, wordBreak: "break-all", flex: 1 }}>
                {bridgeCmd}
              </div>
              <CopyButton text={bridgeCmd} label={t("wiz.queueCopy")} small />
            </div>
          </div>
        ) : null}
        {tokens.loading && !tokens.data ? <Loading /> : null}
        {tokens.error ? <ErrorBanner message={tokens.error} /> : null}
        {(tokens.data?.items ?? []).length > 0 ? (
          <div className="stack" style={{ gap: 4 }}>
            {(tokens.data?.items ?? []).map((tk) => (
              <div key={tk.id} className="row spread wrap" style={{ fontSize: 13 }}>
                <span>
                  <b>{tk.label}</b> <span className="mono faint">({tk.tokenHint})</span>
                </span>
                <button
                  type="button"
                  className="ghost small"
                  disabled={busy}
                  onClick={() => {
                    setRemoveError(null);
                    setRemoveTarget({ kind: "jmap", id: tk.id, label: tk.label });
                  }}
                >
                  {t("common.remove")}
                </button>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {/* Domain Reputation Suite: MTA-STS, TLS-RPT, DMARC Aggregate XML */}
      <div style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }} className="stack">
        <b>{t("eco.domainSuiteTitle")}</b>
        {domains.loading && !domains.data ? <Loading /> : null}
        {domains.error ? <ErrorBanner message={domains.error} /> : null}
        {(domains.data?.items ?? []).length > 0 ? (
          <div className="row wrap" style={{ gap: 8 }}>
            <select
              aria-label={t("console.colDomain")}
              value={activeDomainId}
              onChange={(e) => setSelectedDomainId(e.target.value)}
            >
              {(domains.data?.items ?? []).map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
            <select
              aria-label={t("eco.mtaModeLabel")}
              value={mtaMode}
              onChange={(e) => setMtaMode(e.target.value as MtaStsMode)}
            >
              <option value="none">MTA-STS: none</option>
              <option value="testing">MTA-STS: testing</option>
              <option value="enforce">MTA-STS: enforce</option>
            </select>
            <button type="button" className="small" disabled={busy || publishingDns} onClick={() => void updatePolicy()}>
              {t("common.save")}
            </button>
            {activeDomain ? (
              <button
                type="button"
                className="small primary"
                disabled={busy || publishingDns}
                onClick={() => void publishDnsToCloudflare()}
              >
                {publishingDns ? t("eco.publishingDns") : t("eco.publishDnsBtn")}
              </button>
            ) : null}
          </div>
        ) : null}
        {activeDomainId && reputation.loading && !reputation.data ? <Loading /> : null}
        {reputation.error ? <ErrorBanner message={reputation.error} /> : null}
        {reputation.data?.policy ? (
          <div className="stack" style={{ gap: 6, marginTop: 6 }}>
            {reputation.data.policy.recommendedDns.map((rec, i) => (
              <div
                key={`${rec.name}:${rec.content}:${i}`}
                className="row spread wrap"
                style={{ gap: 8 }}
              >
                <div className="mono faint" style={{ fontSize: 11, wordBreak: "break-all", flex: 1 }}>
                  <b>{rec.name}</b> TXT {rec.content}
                </div>
                <CopyButton text={rec.content} small />
              </div>
            ))}
          </div>
        ) : null}
        <div className="stack" style={{ gap: 8, marginTop: 6 }}>
          <textarea
            className="search mono"
            rows={4}
            aria-label={t("eco.dmarcXmlPlaceholder")}
            placeholder={t("eco.dmarcXmlPlaceholder")}
            value={xmlDraft}
            onChange={(e) => setXmlDraft(e.target.value)}
            style={{ width: "100%" }}
          />
          <div className="row-end">
            <button type="button" className="small" disabled={busy || !xmlDraft.trim()} onClick={() => void importDmarc()}>
              {t("eco.importDmarc")}
            </button>
          </div>
        </div>
        {dmarcReports.loading && !dmarcReports.data ? <Loading /> : null}
        {dmarcReports.error ? <ErrorBanner message={dmarcReports.error} /> : null}
        {(dmarcReports.data?.items ?? []).length > 0 ? (
          <div className="stack" style={{ gap: 4, marginTop: 4 }}>
            {(dmarcReports.data?.items ?? []).slice(0, 5).map((rep) => (
              <div key={rep.id} className="banner row spread wrap" style={{ fontSize: 12 }}>
                <span>
                  <b>{rep.domain}</b> ({rep.orgName})
                </span>
                <span>
                  {t("eco.dmarcPassRate", {
                    pct: rep.passRatePct,
                    pass: rep.passCount,
                    total: rep.totalCount,
                  })}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {/* MailVault E2E Keyring */}
      <div style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }} className="stack">
        <div className="row spread wrap" style={{ gap: 8 }}>
          <b>{t("eco.e2eHeading")}</b>
          <span className="pill neutral" style={{ fontSize: 11 }}>
            E2E v3 · ECDSA-P256 ·{" "}
            {isPasskeyPrfSupported()
              ? lang() === "vi"
                ? "Hỗ trợ Passkey PRF"
                : "Passkey PRF Ready"
              : lang() === "vi"
                ? "Chế độ Mật khẩu"
                : "Passphrase Mode"}
          </span>
        </div>
        <div className="muted" style={{ fontSize: 13 }}>
          {t("eco.e2eNote")}
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          <input
            className="search"
            type="password"
            aria-label={t("eco.pgpPassHint")}
            placeholder={t("eco.pgpPassHint")}
            value={pgpPassphrase}
            onChange={(e) => setPgpPassphrase(e.target.value)}
            style={{ maxWidth: 260 }}
          />
          <button type="button" className="small primary" disabled={busy} onClick={() => void generatePgp()}>
            {t("eco.pgpGenerateBtn")}
          </button>
        </div>
        {pgpKeys.loading && !pgpKeys.data ? <Loading /> : null}
        {pgpKeys.error ? <ErrorBanner message={pgpKeys.error} /> : null}
        {(pgpKeys.data?.items ?? []).map((k) => (
          <div key={k.id} className="row spread wrap" style={{ fontSize: 12, gap: 8 }}>
            <span className="mono">
              {k.label} ({k.fingerprint.slice(0, 16)}...)
            </span>
            <div className="row wrap" style={{ gap: 6 }}>
              <CopyButton text={k.armoredPublicKey} small />
              <button
                type="button"
                className="ghost small"
                onClick={() => downloadPublicKey(k.fingerprint, k.armoredPublicKey)}
              >
                {t("msg.download")}
              </button>
              <button
                type="button"
                className="ghost small"
                disabled={busy}
                onClick={() => {
                  setRemoveError(null);
                  setRemoveTarget({ kind: "pgp", id: k.id, label: k.label });
                }}
              >
                {t("common.remove")}
              </button>
            </div>
          </div>
        ))}
      </div>

      {removeTarget ? (
        <ConfirmDialog
          title={
            removeTarget.kind === "jmap"
              ? t("eco.revokeJmapTitle")
              : t("eco.deletePgpTitle")
          }
          confirmLabel={
            removeTarget.kind === "jmap" ? t("console.sessionRevoke") : t("common.remove")
          }
          description={
            <>
              <div>
                {removeTarget.kind === "jmap"
                  ? t("eco.revokeJmapDesc", { label: removeTarget.label })
                  : t("eco.deletePgpDesc", { label: removeTarget.label })}
              </div>
              {removeError ? (
                <div style={{ marginTop: 10 }}>
                  <ErrorBanner message={removeError} />
                </div>
              ) : null}
            </>
          }
          onConfirm={() => void confirmRemove()}
          onClose={() => {
            setRemoveTarget(null);
            setRemoveError(null);
          }}
        />
      ) : null}
    </div>
  );
}
