import { useState } from "react";
import { api, ApiClientError } from "../lib/api";
import { useAsync } from "../lib/useAsync";
import { relativeTime } from "../lib/format";
import { lang, rulePhrases, t } from "../lib/i18n";
import { describeRule } from "@mailvault/shared/constants";
import type { Rule, RuleAction, RuleExtractMode, RuleMatch } from "@mailvault/shared";
import { ConfirmDialog, ErrorBanner, Loading, Menu } from "./ui";

function ruleSummary(r: Rule): string {
  return describeRule(r.match, r.action, rulePhrases());
}

/**
 * Rules are deliberately small: match on who sent it or what the subject says, then file
 * it or extract structured JSON to a signed HTTPS webhook. There is no delete action to choose,
 * because a rule that destroys mail is the one outcome this app promises it will not have.
 */
export function RulesCard() {
  const isVi = lang() === "vi";
  const { data, loading, reload, error } = useAsync(() => api.listRules(), []);
  const [senderDomain, setSenderDomain] = useState("");
  const [subjectContains, setSubjectContains] = useState("");
  const [archive, setArchive] = useState(true);
  const [tag, setTag] = useState("");
  const [extractMode, setExtractMode] = useState<"" | RuleExtractMode>("");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [extractPreview, setExtractPreview] = useState<string | null>(null);
  const [testingExtract, setTestingExtract] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [deletingRule, setDeletingRule] = useState<Rule | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const rules = data?.items ?? [];
  const nothingToMatch = !senderDomain.trim() && !subjectContains.trim();
  const nothingToDo = !archive && !tag.trim() && !extractMode && !webhookUrl.trim();

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    const match: RuleMatch = {};
    if (senderDomain.trim()) match.senderDomain = senderDomain.trim().toLowerCase();
    if (subjectContains.trim()) match.subjectContains = subjectContains.trim();
    const action: RuleAction = {};
    if (archive) action.archive = true;
    if (tag.trim()) action.tag = tag.trim();
    if (extractMode) action.extractMode = extractMode;
    if (webhookUrl.trim()) action.webhookUrl = webhookUrl.trim();
    try {
      await api.createRule({ match, action });
      setSenderDomain("");
      setSubjectContains("");
      setTag("");
      setExtractMode("");
      setWebhookUrl("");
      setExtractPreview(null);
      setArchive(true);
      reload();
    } catch (err) {
      setProblem(err instanceof ApiClientError ? err.message : t("rule.createFail"));
    } finally {
      setBusy(false);
    }
  }

  async function runExtractPreview() {
    const mode: RuleExtractMode = extractMode || "invoice_json";
    setTestingExtract(true);
    setProblem(null);
    try {
      const sample =
        mode === "otp_and_links"
          ? {
              subject: "Your MailVault verification code is 849201",
              text: "Use code 849201 within 10 minutes or verify at https://app.mailvault.example/verify?token=abc123",
              from: "security@github.com",
            }
          : mode === "invoice_json"
            ? {
                subject: "Invoice #INV-2026-0842 from CloudEdge",
                text: "Total due: $249.00 USD. Due date: 2026-12-31. Thank you for using CloudEdge.",
                from: "billing@cloudedge.io",
              }
            : {
                subject: "Action required: Please approve Q4 domain renewal",
                text: "Please confirm renewal before Friday deadline so MX delivery continues without interruption.",
                from: "ops@partner.dev",
              };
      const res = await api.testRuleExtract({ mode, ...sample });
      setExtractPreview(JSON.stringify(res.payload, null, 2));
    } catch (err) {
      setProblem(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setTestingExtract(false);
    }
  }

  async function confirmDrop() {
    if (!deletingRule || busy) return;
    setBusy(true);
    setDeleteError(null);
    setProblem(null);
    try {
      await api.deleteRule(deletingRule.id);
      setDeletingRule(null);
      setDeleteError(null);
      reload();
    } catch (err) {
      setDeleteError(err instanceof ApiClientError ? err.message : t("rule.deleteFail"));
    } finally {
      setBusy(false);
    }
  }

  async function toggleEnabled(r: Rule) {
    setBusy(true);
    setProblem(null);
    try {
      await api.updateRule(r.id, { enabled: !r.enabled });
      reload();
    } catch (err) {
      setProblem(err instanceof ApiClientError ? err.message : t("common.updateFail"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card mt">
      <h2 style={{ marginTop: 0 }}>{t("rule.title")}</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        {t("rule.intro")}
      </p>

      {loading && !data && <Loading />}
      {error && <ErrorBanner message={error} />}
      {problem && <ErrorBanner message={problem} />}

      {rules.length > 0 && (
        <ul className="msglist" style={{ marginBottom: 12 }}>
          {rules.map((r) => (
            <li key={r.id} className="entity">
              <div className="entity-summary">
                <div className="entity-id">
                  <div className="entity-name">{ruleSummary(r)}</div>
                  <div className="entity-facts">
                    <span>{t(r.hits === 1 ? "rule.hitOnce" : "rule.hits", { n: r.hits })}</span>
                    {r.lastHitAt ? (
                      <span>{t("rule.last", { at: relativeTime(r.lastHitAt) })}</span>
                    ) : (
                      <span>{t("rule.never")}</span>
                    )}
                    {r.action.extractMode ? (
                      <span className="pill neutral">JSON: {r.action.extractMode}</span>
                    ) : null}
                    {r.action.webhookUrl ? (
                      <span className="pill neutral">HMAC Webhook</span>
                    ) : null}
                    {!r.enabled ? <span className="pill neutral">{t("rule.paused")}</span> : null}
                  </div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <button type="button" className="ghost small" disabled={busy} onClick={() => void toggleEnabled(r)}>
                    {t(r.enabled ? "rule.pause" : "rule.resume")}
                  </button>
                  <Menu
                    small
                    items={[
                      {
                        label: t("rule.delete"),
                        danger: true,
                        disabled: busy,
                        onSelect: () => {
                          setDeleteError(null);
                          setDeletingRule(r);
                        },
                      },
                    ]}
                  />
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      {/* The form is folded because it is used when a rule is written, not every time the
          screen is opened — and left open on a phone it was more screen than the rules are. */}
      <details className="fold mt">
        <summary>{t("rule.newTitle")}</summary>
        <div className="fold-body">
          <form onSubmit={add}>
            <div
              className="grid"
              style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(200px, 100%), 1fr))" }}
            >
              <div className="field">
                <label htmlFor="rule-sender">{t("rule.sender")}</label>
                <input
                  id="rule-sender"
                  value={senderDomain}
                  onChange={(e) => setSenderDomain(e.target.value)}
                  placeholder="newsletters.github.com"
                  maxLength={253}
                />
              </div>
              <div className="field">
                <label htmlFor="rule-subject">{t("rule.subject")}</label>
                <input
                  id="rule-subject"
                  value={subjectContains}
                  onChange={(e) => setSubjectContains(e.target.value)}
                  placeholder="receipt"
                  maxLength={120}
                />
              </div>
              <div className="field">
                <label htmlFor="rule-tag">{t("rule.tag")}</label>
                <input
                  id="rule-tag"
                  value={tag}
                  onChange={(e) => setTag(e.target.value)}
                  placeholder="newsletters"
                  maxLength={60}
                />
              </div>
              <div className="field">
                <label htmlFor="rule-extract">
                  {isVi ? "Trích xuất JSON (Programmable Mail)" : "JSON Extraction (Programmable Mail)"}
                </label>
                <select
                  id="rule-extract"
                  value={extractMode}
                  onChange={(e) => setExtractMode(e.target.value as "" | RuleExtractMode)}
                >
                  <option value="">{isVi ? "Không trích xuất" : "None"}</option>
                  <option value="otp_and_links">
                    {isVi ? "Mã OTP & Liên kết xác minh" : "OTP & Verification Links"}
                  </option>
                  <option value="invoice_json">
                    {isVi ? "Hóa đơn & Số tiền (JSON)" : "Invoice & Amount (JSON)"}
                  </option>
                  <option value="summary_json">
                    {isVi ? "Tóm tắt & Hành động (JSON)" : "Summary & Action Items (JSON)"}
                  </option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="rule-webhook">
                  {isVi ? "Webhook HTTPS (ký HMAC-SHA256)" : "HTTPS Webhook (HMAC-SHA256 Signed)"}
                </label>
                <input
                  id="rule-webhook"
                  type="url"
                  value={webhookUrl}
                  onChange={(e) => setWebhookUrl(e.target.value)}
                  placeholder="https://hooks.example.com/mailvault"
                  maxLength={512}
                />
              </div>
            </div>
            <label className="row" style={{ cursor: "pointer", marginTop: 8 }}>
              <input
                type="checkbox"
                style={{ width: "auto" }}
                checked={archive}
                onChange={(e) => setArchive(e.target.checked)}
              />
              {t("rule.file")}
            </label>
            <div className="row wrap" style={{ marginTop: 10, gap: 8, justifyContent: "space-between" }}>
              <button
                type="button"
                className="ghost small"
                disabled={testingExtract}
                onClick={() => void runExtractPreview()}
              >
                {testingExtract
                  ? isVi
                    ? "Đang trích xuất..."
                    : "Extracting..."
                  : isVi
                    ? "Thử trích xuất JSON"
                    : "Test JSON extraction"}
              </button>
              <div className="row-end" style={{ gap: 8 }}>
                {nothingToMatch && <span className="field-problem">{t("rule.needsMatch")}</span>}
                {nothingToDo && <span className="field-problem">{t("rule.needsAction")}</span>}
                <button
                  type="submit"
                  className="primary"
                  disabled={busy || nothingToMatch || nothingToDo}
                >
                  {t("rule.add")}
                </button>
              </div>
            </div>
            {extractPreview ? (
              <pre
                className="mono"
                style={{
                  marginTop: 10,
                  padding: 10,
                  borderRadius: 8,
                  background: "var(--surface-2, var(--bg))",
                  border: "1px solid var(--border)",
                  fontSize: 12,
                  overflowX: "auto",
                }}
              >
                {extractPreview}
              </pre>
            ) : null}
          </form>
        </div>
      </details>

      {deletingRule ? (
        <ConfirmDialog
          title={t("rule.delete")}
          confirmLabel={t("rule.delete")}
          description={
            <>
              <div>{ruleSummary(deletingRule)}</div>
              {deleteError ? (
                <div style={{ marginTop: 10 }}>
                  <ErrorBanner message={deleteError} />
                </div>
              ) : null}
            </>
          }
          onConfirm={() => void confirmDrop()}
          onClose={() => {
            setDeletingRule(null);
            setDeleteError(null);
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * Senders that hold more than one alias. Judged on the envelope sender, which SPF has to
 * have agreed about, rather than on a `From:` header anyone can type.
 */
export function AddressReuseCard() {
  const { data, loading, error } = useAsync(() => api.addressReuse(), []);
  const items = data?.items ?? [];

  if (loading && !data) {
    return (
      <div className="card mt">
        <h2 style={{ marginTop: 0 }}>{t("reuse.title")}</h2>
        <Loading />
      </div>
    );
  }
  if (error) {
    return (
      <div className="card mt">
        <h2 style={{ marginTop: 0 }}>{t("reuse.title")}</h2>
        <ErrorBanner message={error} />
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <div className="card mt">
        <h2 style={{ marginTop: 0 }}>{t("reuse.title")}</h2>
        <p className="muted" style={{ marginBottom: 0 }}>
          {t("reuse.none")}
        </p>
      </div>
    );
  }

  return (
    <div className="card mt">
      <h2 style={{ marginTop: 0 }}>{t("reuse.title")}</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        {t("reuse.intro")}
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t("reuse.sender")}</th>
              <th>{t("reuse.aliases")}</th>
              <th>{t("reuse.mail")}</th>
              <th>{t("reuse.first")}</th>
              <th>{t("reuse.last")}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((r) => (
              <tr key={r.senderDomain}>
                <td className="addr">{r.senderDomain}</td>
                <td>{r.aliases}</td>
                <td>{r.messages}</td>
                <td className="muted">{relativeTime(r.firstSeen)}</td>
                <td className="muted">{relativeTime(r.lastSeen)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
