import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  ApiClientError,
  type AgentKey,
  type AgentScope,
  type AgentSendRequest,
  type AgentWebhook,
} from "../../lib/api";
import { SNIPPET_TABS, snippet, type SnippetId } from "../../lib/agentSnippets";
import { copyText } from "../../lib/clipboard";
import { relativeTime } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useAsync } from "../../lib/useAsync";
import { ConfirmDialog, ErrorBanner, Loading, PageHeader } from "../../components/ui";

/**
 * Settings › Hộp thư cho AI agent & kiểm thử. One page for everything an agent or a CI job
 * needs: what is waiting for the owner (send approvals, quarantined mail) comes first, then the
 * keys, webhooks and live test namespaces, then copy-paste snippets. A key or webhook secret is
 * shown exactly once, right after it is created.
 */

const SCOPES: AgentScope[] = ["read", "wait", "send", "namespaces"];

const STATUS_CLS: Record<AgentSendRequest["status"] | "RISK", string> = {
  PENDING: "agt-status agt-status--wait",
  APPROVED: "agt-status agt-status--wait",
  SENT: "agt-status agt-status--ok",
  FAILED: "agt-status agt-status--bad",
  REJECTED: "agt-status agt-status--muted",
  EXPIRED: "agt-status agt-status--muted",
  CANCELLED: "agt-status agt-status--muted",
  RISK: "agt-status agt-status--bad",
};

function errorText(e: unknown): string {
  return e instanceof ApiClientError ? e.message : e instanceof Error ? e.message : t("set.requestFailed");
}

function CopyButton({ value, label }: { value: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="ghost small"
      onClick={() =>
        void copyText(value).then((ok) => {
          setDone(ok);
          window.setTimeout(() => setDone(false), 1500);
        })
      }
    >
      {done ? t("agt.copied") : (label ?? t("agt.copy"))}
    </button>
  );
}

function SecretOnce({ title, secret, note, onDone }: { title: string; secret: string; note: string; onDone: () => void }) {
  return (
    <div className="agt-secret" role="status">
      <div className="agt-secret-head">{title}</div>
      <code className="agt-secret-val mono">{secret}</code>
      <p className="faint t-xs m-0">{note}</p>
      <div className="row wrap">
        <CopyButton value={secret} />
        <button type="button" className="ghost small" onClick={onDone}>
          {t("agt.done")}
        </button>
      </div>
    </div>
  );
}

function ApprovalRow({ req, busy, onDecide }: { req: AgentSendRequest; busy: boolean; onDecide: (id: string, ok: boolean) => void }) {
  return (
    <li className="agt-approval">
      <div className="agt-approval-meta">
        <span className="mono">{req.from}</span>
        <span className="faint">→</span>
        <span className="mono">{[...req.to, ...req.cc].join(", ")}</span>
      </div>
      <div className="agt-approval-subject">{req.subject || t("agt.noSubject")}</div>
      <pre className="agt-approval-body">{req.text.length > 600 ? `${req.text.slice(0, 600)}…` : req.text}</pre>
      {req.reason ? (
        <div className="faint t-xs">
          {t("agt.reason")}: {req.reason}
        </div>
      ) : null}
      <div className="agt-approval-foot">
        <span className="faint t-xs">
          {t("agt.byKey", { key: req.keyLabel ?? "?" })} · {relativeTime(req.createdAt)} · {t("agt.expires", { at: relativeTime(req.expiresAt) })}
        </span>
        <div className="row">
          <button type="button" className="ghost small" disabled={busy} onClick={() => onDecide(req.id, false)}>
            {t("agt.reject")}
          </button>
          <button type="button" className="primary small" disabled={busy} onClick={() => onDecide(req.id, true)}>
            {t("agt.approve")}
          </button>
        </div>
      </div>
    </li>
  );
}

export function AgentInboxSettings() {
  const overviewQ = useAsync(() => api.agentOverview(), []);
  const aliasesQ = useAsync(() => api.listAliases(undefined, "active"), []);
  const quarantineQ = useAsync(() => api.agentQuarantine(), []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // New key form.
  const [label, setLabel] = useState("");
  const [scopes, setScopes] = useState<AgentScope[]>(["read", "wait"]);
  const [keyAliases, setKeyAliases] = useState<string[]>([]);
  const [expiry, setExpiry] = useState("90");
  const [newToken, setNewToken] = useState<{ token: string; label: string } | null>(null);

  // New webhook form.
  const [hookLabel, setHookLabel] = useState("");
  const [hookUrl, setHookUrl] = useState("");
  const [newSecret, setNewSecret] = useState<{ secret: string; label: string } | null>(null);

  const [revoking, setRevoking] = useState<AgentKey | null>(null);
  const [deletingHook, setDeletingHook] = useState<AgentWebhook | null>(null);
  const [tab, setTab] = useState<SnippetId>("ts");
  const [notice, setNotice] = useState<string | null>(null);
  // Action results print at the top of the page; the forms that cause them sit far below on a
  // phone, so bring the line into view instead of failing (or succeeding) off-screen.
  const statusRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error || notice) statusRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [error, notice]);

  const ov = overviewQ.data;
  const aliases = useMemo(() => aliasesQ.data?.items ?? [], [aliasesQ.data]);
  const activeKeys = (ov?.keys ?? []).filter((k) => !k.revokedAt);
  const aliasAddr = (id: string) => aliases.find((a) => a.id === id)?.address ?? id;
  const rest = ov?.endpoints.rest ?? `${location.origin}/api/agent/v1`;
  const mcp = ov?.endpoints.mcp ?? `${rest}/mcp`;

  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  return (
    <div className="page stack g-16">
      <PageHeader title={t("stg.agents")} />
      <div ref={statusRef} className="stack g-8" hidden={!error && !notice}>
        {error ? <ErrorBanner message={error} /> : null}
        {notice ? (
          <div className="banner" role="status">
            {notice}
          </div>
        ) : null}
      </div>
      {overviewQ.loading && !ov ? <Loading /> : null}
      {overviewQ.error ? (
        <ErrorBanner message={overviewQ.error} onRetry={overviewQ.reload} retrying={overviewQ.loading} />
      ) : null}

      <div className="agt">
        <section className="agt-block" aria-labelledby="agt-ep">
          <h2 id="agt-ep" className="agt-h">
            {t("agt.endpoints")}
          </h2>
          <dl className="agt-kv">
            <dt>REST</dt>
            <dd>
              <code className="mono">{rest}</code>
              <CopyButton value={rest} />
            </dd>
            <dt>MCP</dt>
            <dd>
              <code className="mono">{mcp}</code>
              <CopyButton value={mcp} />
            </dd>
          </dl>
          <ul className="agt-facts">
            <li>{t("agt.fact.scoped")}</li>
            <li>{t("agt.fact.approval")}</li>
            <li>{t("agt.fact.untrusted")}</li>
          </ul>
        </section>

        <section className="agt-block" aria-labelledby="agt-approvals">
          <h2 id="agt-approvals" className="agt-h">
            {t("agt.approvals")} {ov && ov.pending.length > 0 ? <span className="agt-count">{ov.pending.length}</span> : null}
          </h2>
          {ov && ov.pending.length === 0 ? <p className="faint t-xs m-0">{t("agt.approvalsNone")}</p> : null}
          {ov && ov.pending.length > 0 ? (
            <ul className="agt-list">
              {ov.pending.map((r) => (
                <ApprovalRow
                  key={r.id}
                  req={r}
                  busy={busy}
                  onDecide={(id, ok) =>
                    void run(async () => {
                      const res = ok ? await api.approveSendRequest(id) : await api.rejectSendRequest(id);
                      setNotice(
                        res.request.status === "SENT"
                          ? t("agt.sent")
                          : res.request.status === "FAILED"
                            ? t("agt.sendFailed", { msg: res.request.error?.message ?? "" })
                            : t("agt.rejected"),
                      );
                      overviewQ.reload();
                    })
                  }
                />
              ))}
            </ul>
          ) : null}
          {ov && ov.recent.length > 0 ? (
            <details className="agt-recent">
              <summary className="faint t-xs">{t("agt.recent")}</summary>
              <ul className="agt-rows">
                {ov.recent.map((r) => (
                  <li key={r.id}>
                    <span className={STATUS_CLS[r.status]}>{t(`agt.status.${r.status}`)}</span>
                    <span className="agt-ellipsis">{r.subject}</span>
                    <span className="faint mono t-xs">{r.to.join(", ")}</span>
                    <span className="faint t-xs">{relativeTime(r.decidedAt ?? r.createdAt)}</span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </section>

        <section className="agt-block" aria-labelledby="agt-quarantine">
          <h2 id="agt-quarantine" className="agt-h">
            {t("agt.quarantine")} {ov && ov.quarantinedCount > 0 ? <span className="agt-count">{ov.quarantinedCount}</span> : null}
          </h2>
          <p className="faint t-xs m-0">{t("agt.quarantineIntro")}</p>
          {quarantineQ.data && quarantineQ.data.items.length > 0 ? (
            <ul className="agt-rows agt-rows--q">
              {quarantineQ.data.items.map((q) => (
                <li key={q.messageId}>
                  <span className={STATUS_CLS.RISK}>{t("agt.risk.high")}</span>
                  <div className="agt-cell-main">
                    <a className="agt-ellipsis" href={`#/messages/${q.messageId}`}>
                      {q.subject || t("agt.noSubject")}
                    </a>
                    <span className="faint t-xs">
                      {[q.from, q.reasons.map((r) => t(`agt.reasonCode.${r.replace(/_(\w)/g, (_m, c: string) => c.toUpperCase())}`)).join(" · ")]
                        .filter(Boolean)
                        .join(" — ")}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="ghost small"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await api.releaseQuarantine(q.messageId);
                        quarantineQ.reload();
                        overviewQ.reload();
                      })
                    }
                  >
                    {t("agt.release")}
                  </button>
                </li>
              ))}
            </ul>
          ) : quarantineQ.data ? (
            <p className="faint t-xs m-0">{t("agt.quarantineNone")}</p>
          ) : null}
        </section>

        <section className="agt-block" aria-labelledby="agt-keys">
          <h2 id="agt-keys" className="agt-h">
            {t("agt.keys")}
          </h2>
          {newToken ? (
            <SecretOnce
              title={t("agt.tokenTitle", { label: newToken.label })}
              secret={newToken.token}
              note={t("agt.tokenOnce")}
              onDone={() => setNewToken(null)}
            />
          ) : (
            <form
              className="agt-form"
              onSubmit={(e) => {
                e.preventDefault();
                const chosen = keyAliases.length ? keyAliases : aliases[0] ? [aliases[0].id] : [];
                if (!label.trim() || chosen.length === 0 || scopes.length === 0) return;
                void run(async () => {
                  const res = await api.createAgentKey({
                    label: label.trim(),
                    scopes,
                    aliasIds: chosen,
                    ...(expiry !== "0" ? { expiresInDays: Number(expiry) } : {}),
                  });
                  setNewToken({ token: res.token, label: res.key.label });
                  setLabel("");
                  setKeyAliases([]);
                  overviewQ.reload();
                });
              }}
            >
              <div className="field">
                <label htmlFor="agt-key-label">{t("agt.keyLabel")}</label>
                <input
                  id="agt-key-label"
                  value={label}
                  maxLength={60}
                  placeholder={t("agt.keyLabelPh")}
                  onChange={(e) => setLabel(e.target.value)}
                />
              </div>
              <fieldset className="agt-fieldset">
                <legend>{t("agt.aliases")}</legend>
                <div className="agt-checks">
                  {aliases.map((a, i) => {
                    const checked = keyAliases.length ? keyAliases.includes(a.id) : i === 0;
                    return (
                      <label key={a.id} className="agt-check">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => setKeyAliases(toggle(keyAliases.length ? keyAliases : aliases[0] ? [aliases[0].id] : [], a.id))}
                        />
                        <span className="mono">{a.address}</span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>
              <fieldset className="agt-fieldset">
                <legend>{t("agt.scopes")}</legend>
                <div className="agt-checks">
                  {SCOPES.map((s) => (
                    <label key={s} className="agt-check">
                      <input type="checkbox" checked={scopes.includes(s)} onChange={() => setScopes(toggle(scopes, s))} />
                      <span>
                        <strong>{t(`agt.scope.${s}`)}</strong> <span className="faint">{t(`agt.scope.${s}.hint`)}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <div className="agt-form-foot">
                <div className="field agt-expiry">
                  <label htmlFor="agt-key-exp">{t("agt.expiry")}</label>
                  <select id="agt-key-exp" value={expiry} onChange={(e) => setExpiry(e.target.value)}>
                    <option value="7">{t("agt.days", { n: 7 })}</option>
                    <option value="30">{t("agt.days", { n: 30 })}</option>
                    <option value="90">{t("agt.days", { n: 90 })}</option>
                    <option value="365">{t("agt.days", { n: 365 })}</option>
                    <option value="0">{t("agt.never")}</option>
                  </select>
                </div>
                <button type="submit" className="primary small" disabled={busy || !label.trim() || scopes.length === 0 || aliases.length === 0}>
                  {t("agt.createKey")}
                </button>
              </div>
            </form>
          )}
          {activeKeys.length === 0 && ov ? <p className="faint t-xs m-0">{t("agt.keysNone")}</p> : null}
          {activeKeys.length > 0 ? (
            <ul className="agt-table">
              {activeKeys.map((k) => (
                <li key={k.id}>
                  <div className="agt-cell-main">
                    <div className="agt-name">
                      {k.label} <span className="faint mono t-xs">{k.hint}</span>
                    </div>
                    <div className="agt-sub">
                      {k.scopes.map((s) => (
                        <span key={s} className="agt-tag">
                          {t(`agt.scope.${s}`)}
                        </span>
                      ))}
                      <span className="mono faint">{k.aliases.map((a) => a.address).join(", ")}</span>
                    </div>
                    <div className="faint t-xs">
                      {k.lastUsedAt ? t("agt.lastUsed", { at: relativeTime(k.lastUsedAt) }) : t("agt.neverUsed")}
                      {k.expiresAt ? ` · ${t("agt.expires", { at: relativeTime(k.expiresAt) })}` : ""} · {t("agt.rate", { n: k.ratePerMin })}
                    </div>
                  </div>
                  <button type="button" className="ghost small" disabled={busy} onClick={() => setRevoking(k)}>
                    {t("agt.revoke")}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <section className="agt-block" aria-labelledby="agt-ns">
          <h2 id="agt-ns" className="agt-h">
            {t("agt.namespaces")}
          </h2>
          <p className="faint t-xs m-0">{t("agt.namespacesIntro")}</p>
          {ov && ov.namespaces.length === 0 ? <p className="faint t-xs m-0">{t("agt.namespacesNone")}</p> : null}
          {ov && ov.namespaces.length > 0 ? (
            <ul className="agt-rows agt-rows--3">
              {ov.namespaces.map((n) => (
                <li key={n.id}>
                  <span className="mono agt-ellipsis">{n.address}</span>
                  <span className="faint t-xs">{t("agt.expires", { at: relativeTime(n.expiresAt) })}</span>
                  <button
                    type="button"
                    className="ghost small"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await api.expireAgentNamespace(n.id);
                        overviewQ.reload();
                      })
                    }
                  >
                    {t("agt.expireNow")}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <section className="agt-block" aria-labelledby="agt-hooks">
          <h2 id="agt-hooks" className="agt-h">
            {t("agt.webhooks")}
          </h2>
          {newSecret ? (
            <SecretOnce
              title={t("agt.secretTitle", { label: newSecret.label })}
              secret={newSecret.secret}
              note={t("agt.secretOnce")}
              onDone={() => setNewSecret(null)}
            />
          ) : (
            <form
              className="agt-form agt-form--row"
              onSubmit={(e) => {
                e.preventDefault();
                if (!hookLabel.trim() || !hookUrl.trim()) return;
                void run(async () => {
                  const res = await api.createAgentWebhook({ label: hookLabel.trim(), url: hookUrl.trim(), aliasIds: [] });
                  setNewSecret({ secret: res.secret, label: res.webhook.label });
                  setHookLabel("");
                  setHookUrl("");
                  overviewQ.reload();
                });
              }}
            >
              <div className="field">
                <label htmlFor="agt-hook-label">{t("agt.hookLabel")}</label>
                <input id="agt-hook-label" value={hookLabel} maxLength={60} placeholder="CI" onChange={(e) => setHookLabel(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="agt-hook-url">URL</label>
                <input
                  id="agt-hook-url"
                  type="url"
                  inputMode="url"
                  value={hookUrl}
                  placeholder="https://ci.example.com/hooks/mailvault"
                  onChange={(e) => setHookUrl(e.target.value)}
                />
              </div>
              <button type="submit" className="primary small" disabled={busy || !hookLabel.trim() || !hookUrl.trim()}>
                {t("agt.addHook")}
              </button>
            </form>
          )}
          {ov && ov.webhooks.length === 0 ? <p className="faint t-xs m-0">{t("agt.hooksNone")}</p> : null}
          {ov && ov.webhooks.length > 0 ? (
            <ul className="agt-table">
              {ov.webhooks.map((h) => (
                <li key={h.id}>
                  <div className="agt-cell-main">
                    <div className="agt-name">
                      {h.label} <span className="faint mono t-xs">{h.secretHint}</span>
                    </div>
                    <div className="agt-sub">
                      <span className="mono agt-ellipsis">{h.url}</span>
                    </div>
                    <div className="faint t-xs">
                      {h.disabledAt
                        ? t("agt.hookDisabled")
                        : h.lastError
                          ? t("agt.hookError", { err: h.lastError, n: h.consecutiveFailures })
                          : h.lastOkAt
                            ? t("agt.hookOk", { at: relativeTime(h.lastOkAt) })
                            : t("agt.hookNever")}
                      {" · "}
                      {h.aliasIds.length ? h.aliasIds.map(aliasAddr).join(", ") : t("agt.allAliases")}
                    </div>
                  </div>
                  <div className="row">
                    <button
                      type="button"
                      className="ghost small"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          const r = await api.testAgentWebhook(h.id);
                          setNotice(r.result.ok ? t("agt.testOk") : t("agt.testFail"));
                          overviewQ.reload();
                        })
                      }
                    >
                      {t("agt.test")}
                    </button>
                    <button
                      type="button"
                      className="ghost small"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await api.setAgentWebhookEnabled(h.id, Boolean(h.disabledAt));
                          overviewQ.reload();
                        })
                      }
                    >
                      {h.disabledAt ? t("agt.enable") : t("agt.disable")}
                    </button>
                    <button type="button" className="ghost small" disabled={busy} onClick={() => setDeletingHook(h)}>
                      {t("agt.delete")}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <section className="agt-block" aria-labelledby="agt-sdk">
          <h2 id="agt-sdk" className="agt-h">
            {t("agt.sdk")}
          </h2>
          <div className="agt-tabs" role="tablist" aria-label={t("agt.sdk")}>
            {SNIPPET_TABS.map((s) => (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={tab === s.id}
                className={`agt-tab${tab === s.id ? " is-active" : ""}`}
                onClick={() => setTab(s.id)}
              >
                {s.label}
              </button>
            ))}
          </div>
          <div className="agt-codewrap">
            <pre className="agt-code" role="tabpanel">
              <code>{snippet(tab, rest, mcp)}</code>
            </pre>
            <div className="agt-codecopy">
              <CopyButton value={snippet(tab, rest, mcp)} />
            </div>
          </div>
        </section>
      </div>

      {revoking ? (
        <ConfirmDialog
          title={t("agt.revokeTitle")}
          description={t("agt.revokeBody", { label: revoking.label })}
          confirmLabel={t("agt.revoke")}
          busy={busy}
          error={error}
          onConfirm={() =>
            void run(async () => {
              await api.revokeAgentKey(revoking.id);
              setRevoking(null);
              overviewQ.reload();
            })
          }
          onClose={() => setRevoking(null)}
        />
      ) : null}
      {deletingHook ? (
        <ConfirmDialog
          title={t("agt.deleteHookTitle")}
          description={t("agt.deleteHookBody", { label: deletingHook.label })}
          confirmLabel={t("agt.delete")}
          busy={busy}
          error={error}
          onConfirm={() =>
            void run(async () => {
              await api.deleteAgentWebhook(deletingHook.id);
              setDeletingHook(null);
              overviewQ.reload();
            })
          }
          onClose={() => setDeletingHook(null)}
        />
      ) : null}
    </div>
  );
}
