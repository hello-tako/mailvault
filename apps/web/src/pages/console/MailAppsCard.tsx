import { useMemo, useState } from "react";
import { api, ApiClientError, type GatewayAppPassword, type GatewaySetup } from "../../lib/api";
import { copyText } from "../../lib/clipboard";
import { relativeTime } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useAsync } from "../../lib/useAsync";
import { Link } from "../../lib/router";
import { ConfirmDialog, ErrorBanner, Loading, SectionCard } from "../../components/ui";

/**
 * "Thêm vào Gmail/Outlook": app passwords for the IMAP/SMTP gateway, the server settings a mail
 * app asks for, per-app steps and recent sign-ins. A password is shown exactly once, right after
 * it is created; the list only ever shows its last four characters.
 */

function xmlEscape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
}

/** An Apple configuration profile (unsigned) that adds the account with the password filled in. */
export function buildMobileconfig(setup: GatewaySetup, address: string, password: string, device: string): string {
  const uuid = () =>
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().toUpperCase()
      : `${Date.now().toString(16)}-0000-4000-8000-000000000000`.toUpperCase();
  const a = xmlEscape(address);
  const p = xmlEscape(password.replace(/\s+/g, ""));
  const domain = xmlEscape(address.split("@")[1] ?? "mailvault");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>EmailAccountDescription</key><string>MailVault ${a}</string>
      <key>EmailAccountName</key><string>${a}</string>
      <key>EmailAccountType</key><string>EmailTypeIMAP</string>
      <key>EmailAddress</key><string>${a}</string>
      <key>IncomingMailServerAuthentication</key><string>EmailAuthPassword</string>
      <key>IncomingMailServerHostName</key><string>${xmlEscape(setup.imap.host)}</string>
      <key>IncomingMailServerPortNumber</key><integer>${setup.imap.port}</integer>
      <key>IncomingMailServerUseSSL</key><true/>
      <key>IncomingMailServerUsername</key><string>${a}</string>
      <key>IncomingPassword</key><string>${p}</string>
      <key>OutgoingMailServerAuthentication</key><string>EmailAuthPassword</string>
      <key>OutgoingMailServerHostName</key><string>${xmlEscape(setup.smtp.host)}</string>
      <key>OutgoingMailServerPortNumber</key><integer>${setup.smtp.port}</integer>
      <key>OutgoingMailServerUseSSL</key><true/>
      <key>OutgoingMailServerUsername</key><string>${a}</string>
      <key>OutgoingPasswordSameAsIncomingPassword</key><true/>
      <key>PayloadDisplayName</key><string>MailVault ${a}</string>
      <key>PayloadIdentifier</key><string>store.tungjp.mailvault.mail.${uuid()}</string>
      <key>PayloadType</key><string>com.apple.mail.managed</string>
      <key>PayloadUUID</key><string>${uuid()}</string>
      <key>PayloadVersion</key><integer>1</integer>
      <key>PreventMove</key><false/>
      <key>SMIMEEnabled</key><false/>
    </dict>
  </array>
  <key>PayloadDisplayName</key><string>MailVault — ${a}</string>
  <key>PayloadDescription</key><string>${xmlEscape(`${device} · ${domain}`)}</string>
  <key>PayloadIdentifier</key><string>store.tungjp.mailvault.${uuid()}</string>
  <key>PayloadOrganization</key><string>MailVault</string>
  <key>PayloadRemovalDisallowed</key><false/>
  <key>PayloadType</key><string>Configuration</string>
  <key>PayloadUUID</key><string>${uuid()}</string>
  <key>PayloadVersion</key><integer>1</integer>
</dict>
</plist>
`;
}

function download(name: string, body: string, type: string) {
  const url = URL.createObjectURL(new Blob([body], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function errorText(e: unknown): string {
  return e instanceof ApiClientError ? e.message : e instanceof Error ? e.message : t("set.requestFailed");
}

export function MailAppsCard() {
  const setupQ = useAsync(() => api.gatewaySetup(), []);
  const aliasesQ = useAsync(() => api.listAliases(undefined, "active"), []);
  const listQ = useAsync(() => api.gatewayPasswords(), []);
  const auditQ = useAsync(() => api.gatewayAudit(10), []);
  const [aliasId, setAliasId] = useState("");
  const [device, setDevice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ secret: string; address: string; device: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [revoking, setRevoking] = useState<GatewayAppPassword | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const setup = setupQ.data;
  const aliases = aliasesQ.data?.items ?? [];
  const chosen = aliasId || aliases[0]?.id || "";
  const passwords = useMemo(() => listQ.data?.passwords ?? [], [listQ.data]);

  async function create() {
    if (!chosen || !device.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.createGatewayPassword({ aliasId: chosen, label: device.trim() });
      setCreated({ secret: res.secret, address: res.password.aliasAddress ?? "", device: device.trim() });
      setCopied(false);
      setDevice("");
      listQ.reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (!revoking || busy) return;
    setBusy(true);
    setRevokeError(null);
    try {
      await api.revokeGatewayPassword(revoking.id);
      setRevoking(null);
      listQ.reload();
      auditQ.reload();
    } catch (e) {
      setRevokeError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const imapHost = setup?.imap.host ?? "imap.tungjp.store";
  const smtpHost = setup?.smtp.host ?? "smtp.tungjp.store";

  return (
    <SectionCard
      title={t("mapp.title")}
      description={t("mapp.intro")}
      actions={
        <Link to="/settings/move" className="btn ghost small">
          {t("mapp.wizardLink")}
        </Link>
      }
    >
      <div className="stack">
        {setupQ.loading && !setup ? <Loading /> : null}
        {setupQ.error ? <ErrorBanner message={setupQ.error} /> : null}
        {setup && !setup.enabled ? <div className="banner">{t("mapp.notEnabled")}</div> : null}

        <section className="mapp-block" aria-labelledby="mapp-servers">
          <h3 id="mapp-servers" className="mapp-h">
            {t("mapp.servers")}
          </h3>
          <dl className="mapp-kv">
            <dt>{t("mapp.incoming")}</dt>
            <dd>
              <span className="mono">{imapHost}</span> · 993 · SSL/TLS
              <span className="faint"> (143 · STARTTLS)</span>
            </dd>
            <dt>{t("mapp.outgoing")}</dt>
            <dd>
              <span className="mono">{smtpHost}</span> · 465 · SSL/TLS
              <span className="faint"> (587 · STARTTLS)</span>
            </dd>
            <dt>{t("mapp.username")}</dt>
            <dd>{t("mapp.usernameValue")}</dd>
            <dt>{t("mapp.password")}</dt>
            <dd>{t("mapp.passwordValue")}</dd>
          </dl>
        </section>

        <section className="mapp-block" aria-labelledby="mapp-new">
          <h3 id="mapp-new" className="mapp-h">
            {t("mapp.newTitle")}
          </h3>
          {created ? (
            <div className="mapp-secret-box" role="status">
              <div className="mapp-secret-head">{t("mapp.secretTitle", { device: created.device })}</div>
              <div className="faint t-xs">{created.address}</div>
              <div className="mapp-secret mono">{created.secret}</div>
              <p className="faint t-xs m-0">{t("mapp.secretOnce")}</p>
              <div className="row wrap">
                <button
                  type="button"
                  className="primary small"
                  onClick={() => void copyText(created.secret.replace(/\s+/g, "")).then((ok) => setCopied(ok))}
                >
                  {copied ? t("mapp.copied") : t("mapp.copy")}
                </button>
                {setup ? (
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() =>
                      download(
                        `mailvault-${created.address.replace(/[^a-z0-9@.-]/gi, "_")}.mobileconfig`,
                        buildMobileconfig(setup, created.address, created.secret, created.device),
                        "application/x-apple-aspen-config",
                      )
                    }
                  >
                    {t("mapp.mobileconfig")}
                  </button>
                ) : null}
                <button type="button" className="ghost small" onClick={() => setCreated(null)}>
                  {t("mapp.done")}
                </button>
              </div>
            </div>
          ) : (
            <form
              className="mapp-form"
              onSubmit={(e) => {
                e.preventDefault();
                void create();
              }}
            >
              <div className="field">
                <label htmlFor="mapp-alias">{t("mapp.address")}</label>
                <select id="mapp-alias" value={chosen} onChange={(e) => setAliasId(e.target.value)} disabled={busy}>
                  {aliases.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.address}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="mapp-device">{t("mapp.device")}</label>
                <input
                  id="mapp-device"
                  value={device}
                  maxLength={60}
                  placeholder={t("mapp.devicePlaceholder")}
                  onChange={(e) => setDevice(e.target.value)}
                  disabled={busy}
                />
              </div>
              <button type="submit" className="primary small" disabled={busy || !chosen || !device.trim()}>
                {busy ? t("mapp.creating") : t("mapp.create")}
              </button>
            </form>
          )}
          {error ? <ErrorBanner message={error} /> : null}
        </section>

        <section className="mapp-block" aria-labelledby="mapp-list">
          <h3 id="mapp-list" className="mapp-h">
            {t("mapp.listTitle")}
          </h3>
          {listQ.loading && !listQ.data ? <Loading /> : null}
          {listQ.error ? <ErrorBanner message={listQ.error} /> : null}
          {passwords.length === 0 && !listQ.loading ? <p className="faint t-xs m-0">{t("mapp.none")}</p> : null}
          {passwords.length > 0 ? (
            <ul className="mapp-pw-list">
              {passwords.map((p) => (
                <li key={p.id}>
                  <div className="mapp-pw-main">
                    <div className="mapp-pw-name">
                      {p.label} <span className="faint mono">{t("mapp.endsWith", { hint: p.hint })}</span>
                    </div>
                    <div className="mapp-pw-facts">
                      <span className="mono">{p.aliasAddress ?? p.aliasId}</span>
                      <span>
                        {p.revokedAt
                          ? t("mapp.revoked")
                          : p.lastUsedAt
                            ? t("mapp.lastUsed", { at: relativeTime(p.lastUsedAt), proto: (p.lastUsedProto ?? "").toUpperCase() })
                            : t("mapp.neverUsed")}
                      </span>
                    </div>
                  </div>
                  {!p.revokedAt ? (
                    <button
                      type="button"
                      className="ghost small"
                      disabled={busy}
                      onClick={() => {
                        setRevokeError(null);
                        setRevoking(p);
                      }}
                    >
                      {t("mapp.revoke")}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <section className="mapp-block" aria-labelledby="mapp-guide">
          <h3 id="mapp-guide" className="mapp-h">
            {t("mapp.guideTitle")}
          </h3>
          <ol className="mapp-steps">
            <li>
              <strong>{t("mapp.gmail")}</strong>
              <span>{t("mapp.gmailSteps", { imap: imapHost, smtp: smtpHost })}</span>
            </li>
            <li>
              <strong>{t("mapp.outlook")}</strong>
              <span>{t("mapp.outlookSteps", { imap: imapHost, smtp: smtpHost })}</span>
            </li>
            <li>
              <strong>{t("mapp.apple")}</strong>
              <span>{t("mapp.appleSteps")}</span>
            </li>
          </ol>
          <p className="faint t-xs m-0">{t("mapp.pushNote")}</p>
          <p className="faint t-xs m-0">{t("mapp.sentNote")}</p>
        </section>

        <section className="mapp-block" aria-labelledby="mapp-audit">
          <h3 id="mapp-audit" className="mapp-h">
            {t("mapp.auditTitle")}
          </h3>
          {auditQ.data && auditQ.data.events.length === 0 ? <p className="faint t-xs m-0">{t("mapp.auditNone")}</p> : null}
          {auditQ.data && auditQ.data.events.length > 0 ? (
            <ul className="mapp-audit">
              {auditQ.data.events.map((e) => (
                <li key={e.id}>
                  <span className={e.outcome === "ok" ? "mapp-ok" : "mapp-bad"}>{t(`mapp.outcome.${e.outcome.replace(/_(\w)/g, (_m, c: string) => c.toUpperCase())}`)}</span>
                  <span className="mono">{e.username}</span>
                  <span className="faint">
                    {e.proto.toUpperCase()} · {e.remoteIp ?? "?"} · {relativeTime(e.at)}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      </div>

      {revoking ? (
        <ConfirmDialog
          title={t("mapp.revokeTitle")}
          description={t("mapp.revokeBody", { label: revoking.label })}
          confirmLabel={t("mapp.revoke")}
          busy={busy}
          error={revokeError}
          onConfirm={() => void revoke()}
          onClose={() => setRevoking(null)}
        />
      ) : null}
    </SectionCard>
  );
}
