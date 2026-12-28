import { useCallback, useEffect, useState } from "react";
import { api, ApiClientError, type ImportJob } from "../../lib/api";
import { relativeTime } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useAsync } from "../../lib/useAsync";
import { ConfirmDialog, ErrorBanner, cssVars } from "../../components/ui";
import { GOOGLE_LINKS, cleanGooglePassword, formatBytes, importErrorKey, importProgress } from "./helpers";

/**
 * Bring old mail across: Gmail (imap.gmail.com + a Google app password) or any IMAP server.
 * The password is sent once, sealed by the Worker and never shown again; progress is polled
 * while a job is open. Pause / resume / cancel map 1:1 onto the importer API.
 */

function errorText(e: unknown): string {
  return e instanceof ApiClientError ? e.message : e instanceof Error ? e.message : t("set.requestFailed");
}

const OPEN = new Set(["queued", "running", "paused"]);
const STATUS_CLS: Record<ImportJob["status"], string> = {
  queued: "gx-status is-queued",
  running: "gx-status is-running",
  paused: "gx-status is-paused",
  done: "gx-status is-done",
  failed: "gx-status is-failed",
  cancelled: "gx-status is-cancelled",
};

export function ImportPanel({ aliasId, aliases }: { aliasId: string; aliases: Array<{ id: string; address: string }> }) {
  const statusQ = useAsync(() => api.importStatus(), []);
  const [jobs, setJobs] = useState<ImportJob[] | null>(null);
  const [provider, setProvider] = useState<"gmail" | "imap">("gmail");
  const [target, setTarget] = useState(aliasId);
  const [host, setHost] = useState("");
  const [port, setPort] = useState(993);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [scope, setScope] = useState<"inbox" | "all">("all");
  const [since, setSince] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A failed progress poll is its own line: it clears on the next good poll, and never hides
  // (or is hidden by) the error of something the owner just did.
  const [pollError, setPollError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<ImportJob | null>(null);
  const [resumePw, setResumePw] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!target && aliasId) setTarget(aliasId);
  }, [aliasId, target]);

  const load = useCallback(async () => {
    try {
      const res = await api.importJobs();
      setJobs(res.jobs);
      setPollError(null);
    } catch (e) {
      setPollError(errorText(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const anyOpen = (jobs ?? []).some((j) => OPEN.has(j.status));
  useEffect(() => {
    if (!anyOpen) return;
    // No polling from a background tab; catch up the moment the owner looks again.
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, 3000);
    const onVisible = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [anyOpen, load]);

  async function start() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.createImport({
        aliasId: target || aliasId,
        provider,
        ...(provider === "imap" ? { host: host.trim(), port } : {}),
        username: username.trim(),
        password: provider === "gmail" ? cleanGooglePassword(password) : password,
        scope,
        sinceDate: since || null,
      });
      setPassword("");
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const unavailable = statusQ.data && !statusQ.data.available;
  const ready = Boolean((target || aliasId) && username.trim() && password && (provider === "gmail" || host.trim()));

  return (
    <div className="stack g-16">
      <p className="gx-help">{t("gx.imp.help")}</p>
      {unavailable ? <div className="banner">{t("gx.imp.unavailable")}</div> : null}

      <form
        className="gx-imp-form"
        onSubmit={(e) => {
          e.preventDefault();
          void start();
        }}
      >
        <div className="seg" role="group" aria-label={t("gx.imp.source")}>
          <button type="button" className={provider === "gmail" ? "active" : ""} aria-pressed={provider === "gmail"} onClick={() => setProvider("gmail")}>
            Gmail
          </button>
          <button type="button" className={provider === "imap" ? "active" : ""} aria-pressed={provider === "imap"} onClick={() => setProvider("imap")}>
            {t("gx.imp.otherImap")}
          </button>
        </div>

        {provider === "gmail" ? (
          <ol className="gx-howto gx-howto--tight">
            <li>
              {t("gx.imp.g1")}{" "}
              <a href={GOOGLE_LINKS.twoStep} target="_blank" rel="noopener noreferrer" className="gx-link">
                {t("gx.imp.open")}
              </a>
            </li>
            <li>
              {t("gx.imp.g2")}{" "}
              <a href={GOOGLE_LINKS.imapSettings} target="_blank" rel="noopener noreferrer" className="gx-link">
                {t("gx.imp.open")}
              </a>
            </li>
            <li>
              {t("gx.imp.g3")}{" "}
              <a href={GOOGLE_LINKS.appPasswords} target="_blank" rel="noopener noreferrer" className="gx-link">
                {t("gx.imp.open")}
              </a>
            </li>
          </ol>
        ) : null}

        <div className="gx-imp-grid">
          {provider === "imap" ? (
            <>
              <div className="field">
                <label htmlFor="gx-imp-host">{t("gx.imp.host")}</label>
                <input id="gx-imp-host" value={host} placeholder="imap.example.com" autoComplete="off" onChange={(e) => setHost(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="gx-imp-port">{t("gx.imp.port")}</label>
                <select id="gx-imp-port" value={port} onChange={(e) => setPort(Number(e.target.value))}>
                  <option value={993}>993 · SSL/TLS</option>
                  <option value={143}>143 · STARTTLS</option>
                </select>
              </div>
            </>
          ) : null}
          <div className="field">
            <label htmlFor="gx-imp-user">{provider === "gmail" ? t("gx.imp.gmailAddress") : t("gx.imp.username")}</label>
            <input
              id="gx-imp-user"
              value={username}
              autoComplete="off"
              placeholder={provider === "gmail" ? "ban@gmail.com" : ""}
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="gx-imp-pass">{provider === "gmail" ? t("gx.imp.googlePassword") : t("gx.imp.password")}</label>
            <input
              id="gx-imp-pass"
              type="password"
              value={password}
              autoComplete="new-password"
              placeholder={provider === "gmail" ? "abcd efgh ijkl mnop" : ""}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="gx-imp-target">{t("gx.imp.target")}</label>
            <select id="gx-imp-target" value={target || aliasId} onChange={(e) => setTarget(e.target.value)}>
              {aliases.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.address}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="gx-imp-scope">{t("gx.imp.scope")}</label>
            <select id="gx-imp-scope" value={scope} onChange={(e) => setScope(e.target.value as "inbox" | "all")}>
              <option value="all">{t("gx.imp.scopeAll")}</option>
              <option value="inbox">{t("gx.imp.scopeInbox")}</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="gx-imp-since">{t("gx.imp.since")}</label>
            <input id="gx-imp-since" type="date" value={since} onChange={(e) => setSince(e.target.value)} />
          </div>
        </div>
        <p className="gx-help">{t("gx.imp.safety")}</p>
        <div>
          <button type="submit" className="primary small" disabled={busy || !ready || Boolean(unavailable)}>
            {busy ? t("gx.imp.starting") : t("gx.imp.start")}
          </button>
        </div>
        {error ? <ErrorBanner message={error} /> : null}
        {pollError ? <ErrorBanner message={pollError} onRetry={() => void load()} /> : null}
      </form>

      {jobs && jobs.length > 0 ? (
        <ul className="gx-jobs" aria-label={t("gx.imp.jobs")}>
          {jobs.map((j) => {
            const p = importProgress(j);
            const err = importErrorKey(j.errorCode);
            const needsPw = (j.status === "failed" || j.status === "paused") && !j.credentialHeld;
            return (
              <li key={j.id} data-testid="gx-job">
                <div className="gx-job-head">
                  <div className="gx-job-who">
                    <strong className="mono">{j.username}</strong>
                    <span className="faint">
                      {j.host} → <span className="mono">{j.aliasAddress ?? j.aliasId}</span>
                    </span>
                  </div>
                  <span className={STATUS_CLS[j.status]}>{t(`gx.imp.st.${j.status}`)}</span>
                </div>
                <div
                  className={`gx-bar${p.indeterminate ? " is-indeterminate" : ""}`}
                  role="progressbar"
                  aria-label={t("gx.imp.progress")}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={p.pct}
                >
                  <span style={cssVars({ "--pct": `${p.pct}%` })} />
                </div>
                <div className="gx-job-facts">
                  <span>{t("gx.imp.count", { done: p.processed.toLocaleString(), total: p.total.toLocaleString() })}</span>
                  <span>{t("gx.imp.imported", { n: j.imported.toLocaleString() })}</span>
                  {j.skippedDuplicate ? <span>{t("gx.imp.dups", { n: j.skippedDuplicate.toLocaleString() })}</span> : null}
                  {j.skippedLarge ? <span>{t("gx.imp.large", { n: j.skippedLarge })}</span> : null}
                  {j.failed ? <span>{t("gx.imp.failed", { n: j.failed })}</span> : null}
                  {j.bytesImported ? <span>{formatBytes(j.bytesImported)}</span> : null}
                  <span className="faint">{relativeTime(j.updatedAt)}</span>
                </div>
                {err ? <div className="gx-fail">{t(err)}</div> : null}
                <div className="row wrap g-8">
                  {j.status === "queued" || j.status === "running" ? (
                    <button type="button" className="ghost small" disabled={busy} onClick={() => void act(() => api.pauseImport(j.id))}>
                      {t("gx.imp.pause")}
                    </button>
                  ) : null}
                  {needsPw ? (
                    <input
                      type="password"
                      className="gx-resume-pw"
                      aria-label={t("gx.imp.password")}
                      placeholder={t("gx.imp.reenter")}
                      value={resumePw[j.id] ?? ""}
                      onChange={(e) => setResumePw((m) => ({ ...m, [j.id]: e.target.value }))}
                    />
                  ) : null}
                  {j.status === "paused" || j.status === "failed" ? (
                    <button
                      type="button"
                      className="primary small"
                      disabled={busy || (needsPw && !resumePw[j.id])}
                      onClick={() => void act(() => api.resumeImport(j.id, resumePw[j.id]))}
                    >
                      {t("gx.imp.resume")}
                    </button>
                  ) : null}
                  {OPEN.has(j.status) || j.status === "failed" ? (
                    <button type="button" className="ghost small" disabled={busy} onClick={() => setCancelling(j)}>
                      {t("gx.imp.cancel")}
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}

      {cancelling ? (
        <ConfirmDialog
          title={t("gx.imp.cancelTitle")}
          description={t("gx.imp.cancelBody")}
          confirmLabel={t("gx.imp.cancel")}
          busy={busy}
          error={null}
          onConfirm={() => {
            const id = cancelling.id;
            setCancelling(null);
            void act(() => api.cancelImport(id));
          }}
          onClose={() => setCancelling(null)}
        />
      ) : null}
    </div>
  );
}
