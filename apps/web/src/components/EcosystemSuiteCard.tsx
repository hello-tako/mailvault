import { useState } from "react";
import type { MtaStsMode } from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { useAsync } from "../lib/useAsync";
import { t } from "../lib/i18n";
import { generateE2eKeyPair } from "../lib/pgp";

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
  const [notice, setNotice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const activeDomainId = selectedDomainId || domains.data?.items[0]?.id || "";
  const reputation = useAsync(
    () => (activeDomainId ? api.getDomainReputation(activeDomainId) : Promise.resolve(null)),
    [activeDomainId],
  );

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
        label: "Browser WebCrypto E2E",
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

  return (
    <div className="card mt stack" style={{ gap: 16 }}>
      <h2 style={{ margin: 0 }}>{t("eco.cardTitle")}</h2>
      {notice ? <div className="banner ok">{notice}</div> : null}
      {err ? <div className="banner error">{err}</div> : null}

      {/* JMAP & Desktop Bridge */}
      <div className="stack" style={{ gap: 8 }}>
        <b>{t("eco.jmapTitle")}</b>
        <div className="muted" style={{ fontSize: 13 }}>
          {t("eco.jmapHint")}
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          <input
            className="search"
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
          <div className="banner ok stack" style={{ gap: 6 }}>
            <div className="mono" style={{ fontSize: 12, wordBreak: "break-all" }}>
              {freshToken}
            </div>
            <div className="mono faint" style={{ fontSize: 11, wordBreak: "break-all" }}>
              MAILVAULT_URL={window.location.origin} MAILVAULT_JMAP_TOKEN={freshToken} node scripts/bridge/mailvault-bridge.mjs
            </div>
          </div>
        ) : null}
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
                  onClick={() => {
                    void api.revokeJmapToken(tk.id).then(() => tokens.reload());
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
        {(domains.data?.items ?? []).length > 0 ? (
          <div className="row wrap" style={{ gap: 8 }}>
            <select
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
              value={mtaMode}
              onChange={(e) => setMtaMode(e.target.value as MtaStsMode)}
            >
              <option value="none">MTA-STS: none</option>
              <option value="testing">MTA-STS: testing</option>
              <option value="enforce">MTA-STS: enforce</option>
            </select>
            <button type="button" className="small" disabled={busy} onClick={() => void updatePolicy()}>
              {t("common.save")}
            </button>
          </div>
        ) : null}
        {reputation.data?.policy ? (
          <div className="stack" style={{ gap: 6, marginTop: 6 }}>
            {reputation.data.policy.recommendedDns.map((rec) => (
              <div key={rec.name} className="mono faint" style={{ fontSize: 11, wordBreak: "break-all" }}>
                <b>{rec.name}</b> TXT {rec.content}
              </div>
            ))}
          </div>
        ) : null}
        <div className="row wrap" style={{ gap: 8, marginTop: 6 }}>
          <input
            className="search"
            placeholder={t("eco.dmarcXmlPlaceholder")}
            value={xmlDraft}
            onChange={(e) => setXmlDraft(e.target.value)}
            style={{ flex: "1 1 260px", fontSize: 12 }}
          />
          <button type="button" className="small" disabled={busy || !xmlDraft.trim()} onClick={() => void importDmarc()}>
            {t("eco.importDmarc")}
          </button>
        </div>
        {(dmarcReports.data?.items ?? []).length > 0 ? (
          <div className="stack" style={{ gap: 4, marginTop: 4 }}>
            {(dmarcReports.data?.items ?? []).slice(0, 5).map((rep) => (
              <div key={rep.id} className="banner row spread wrap" style={{ fontSize: 12 }}>
                <span>
                  <b>{rep.domain}</b> ({rep.orgName})
                </span>
                <span>
                  Pass: {rep.passRatePct}% ({rep.passCount}/{rep.totalCount})
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {/* OpenPGP End-to-End Keyring */}
      <div style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }} className="stack">
        <b>{t("eco.pgpTitle")}</b>
        <div className="row wrap" style={{ gap: 8 }}>
          <input
            className="search"
            type="password"
            placeholder={t("eco.pgpPassHint")}
            value={pgpPassphrase}
            onChange={(e) => setPgpPassphrase(e.target.value)}
            style={{ maxWidth: 260 }}
          />
          <button type="button" className="small primary" disabled={busy} onClick={() => void generatePgp()}>
            {t("eco.pgpGenerateBtn")}
          </button>
        </div>
        {(pgpKeys.data?.items ?? []).map((k) => (
          <div key={k.id} className="row spread wrap" style={{ fontSize: 12 }}>
            <span className="mono">
              {k.label} ({k.fingerprint.slice(0, 16)}...)
            </span>
            <button
              type="button"
              className="ghost small"
              onClick={() => {
                void api.deletePgpKey(k.id).then(() => pgpKeys.reload());
              }}
            >
              {t("common.remove")}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
