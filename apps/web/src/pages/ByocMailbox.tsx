import { useCallback, useEffect, useState } from "react";
import type { ByocMailboxAlias, ByocMailboxMessage, SaasSessionView } from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { lang, t } from "../lib/i18n";
import { Link } from "../lib/router";
import {
  IconAlias,
  IconArchive,
  IconArrowLeft,
  IconCheckCircle,
  IconCloud,
  IconInbox,
  IconRefresh,
  IconSent,
  IconSparkles,
  IconStar,
  IconTrash,
} from "../components/Icons";
import { MessageHtml } from "../components/MessageHtml";
import { Modal, SkeletonList } from "../components/ui";

export type ByocFolder = "inbox" | "unread" | "starred" | "archived" | "trash";

function avatarColorIndex(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return h % 6;
}

function formatShortTime(iso: string): string {
  try {
    const d = new Date(iso);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    }
    return d.toLocaleDateString([], { month: "short", day: "numeric" });
  } catch {
    return iso.slice(0, 10);
  }
}

export interface ByocMailboxCounts {
  inbox: number;
  unread: number;
  starred: number;
  archived: number;
  trash: number;
}

export function ByocMailbox({
  session,
  folder,
  searchQuery,
  onCountsChange,
  onAliasesChange,
  onMetaChange,
  triggerAddAliasSignal = 0,
  triggerTestEmailSignal = 0,
}: {
  session: SaasSessionView | null;
  folder: ByocFolder;
  searchQuery: string;
  onCountsChange?: (counts: ByocMailboxCounts) => void;
  onAliasesChange?: (aliases: ByocMailboxAlias[]) => void;
  onMetaChange?: (meta: { primaryAlias: string | null; primaryDomain: string | null; nodeUrl: string | null }) => void;
  triggerAddAliasSignal?: number;
  triggerTestEmailSignal?: number;
}) {
  const byoc = session?.byoc ?? null;
  const [items, setItems] = useState<ByocMailboxMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ByocMailboxMessage | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [allowRemoteImages, setAllowRemoteImages] = useState(false);

  const [aiBusy, setAiBusy] = useState(false);
  const [aiSummary, setAiSummary] = useState<{
    summary: string;
    keyPoints: string[];
    actionItems: string[];
    provider: string;
  } | null>(null);

  const [toast, setToast] = useState<string | null>(null);
  const [sendingTest, setSendingTest] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [aliasModalOpen, setAliasModalOpen] = useState(false);
  const [newAliasLocal, setNewAliasLocal] = useState("");
  const [newAliasLabel, setNewAliasLabel] = useState("");
  const [aliasBusy, setAliasBusy] = useState(false);
  const [aliasErr, setAliasErr] = useState<string | null>(null);

  const d1Ready = Boolean(byoc?.d1DatabaseId);
  const hasManagedToken = Boolean(byoc?.hasStoredToken);

  const loadList = useCallback(async () => {
    if (!d1Ready || !hasManagedToken) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [msgRes, aliasRes] = await Promise.all([
        api.byocListMessages({ folder, q: searchQuery || undefined, limit: 60 }),
        api.byocListAliases().catch(() => ({ items: [], primaryDomain: null })),
      ]);
      setItems(msgRes.items);
      onCountsChange?.(msgRes.counts);
      onAliasesChange?.(aliasRes.items);
      onMetaChange?.({
        primaryAlias: msgRes.meta.primaryAlias,
        primaryDomain: msgRes.meta.primaryDomain,
        nodeUrl: msgRes.meta.nodeUrl,
      });
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setLoading(false);
    }
  }, [d1Ready, hasManagedToken, folder, searchQuery, onCountsChange, onAliasesChange, onMetaChange]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (triggerAddAliasSignal > 0) {
      setAliasErr(null);
      setAliasModalOpen(true);
    }
  }, [triggerAddAliasSignal]);

  const handleSendTest = useCallback(async () => {
    setSendingTest(true);
    setToast(null);
    try {
      const res = await api.byocSendTestEmail();
      setToast(t("byocmail.testSentToast", { email: res.to }));
      window.setTimeout(() => {
        void loadList();
      }, 3500);
    } catch (err) {
      setToast(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setSendingTest(false);
    }
  }, [loadList]);

  useEffect(() => {
    if (triggerTestEmailSignal > 0) {
      void handleSendTest();
    }
  }, [triggerTestEmailSignal, handleSendTest]);

  const openMessage = useCallback(async (id: string, remoteImages = false) => {
    setSelectedId(id);
    setDetailLoading(true);
    setAiSummary(null);
    setAllowRemoteImages(remoteImages);
    try {
      const msg = await api.byocGetMessage(id, { remoteImages });
      setDetail(msg);
      setItems((prev) => prev.map((m) => (m.id === id ? { ...m, isRead: true } : m)));
    } catch (err) {
      setToast(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setDetailLoading(false);
    }
  }, []);

  async function patchSelected(
    id: string,
    patch: { isRead?: boolean; starred?: boolean; archived?: boolean; trashed?: boolean },
  ) {
    try {
      await api.byocPatchMessage(id, patch);
      if (patch.archived !== undefined || patch.trashed !== undefined) {
        if (selectedId === id) {
          setSelectedId(null);
          setDetail(null);
        }
        await loadList();
      } else {
        setItems((prev) => prev.map((m) => (m.id === id ? { ...m, ...patch } : m)));
        if (detail?.id === id) setDetail((d) => (d ? { ...d, ...patch } : d));
      }
    } catch (err) {
      setToast(err instanceof ApiClientError ? err.message : t("common.error"));
    }
  }

  async function deleteForever(id: string) {
    try {
      await api.byocDeleteMessage(id);
      if (selectedId === id) {
        setSelectedId(null);
        setDetail(null);
      }
      await loadList();
    } catch (err) {
      setToast(err instanceof ApiClientError ? err.message : t("common.error"));
    }
  }

  async function runAiSummary(id: string) {
    setAiBusy(true);
    try {
      const res = await api.byocSummarizeMessage(id, lang() === "en" ? "en" : "vi");
      setAiSummary({
        summary: res.data.summary,
        keyPoints: res.data.keyPoints,
        actionItems: res.data.actionItems,
        provider: `${res.provider} (${res.model})`,
      });
    } catch (err) {
      setToast(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setAiBusy(false);
    }
  }

  async function handleCreateAlias(e: React.FormEvent) {
    e.preventDefault();
    const local = newAliasLocal.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "");
    if (!local) return;
    setAliasBusy(true);
    setAliasErr(null);
    try {
      const created = await api.byocCreateAlias({
        localPart: local,
        ...(newAliasLabel.trim() ? { label: newAliasLabel.trim() } : {}),
      });
      setNewAliasLocal("");
      setNewAliasLabel("");
      setAliasModalOpen(false);
      setToast(`Đã tạo bí danh ${created.address}`);
      await loadList();
    } catch (err) {
      setAliasErr(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setAliasBusy(false);
    }
  }

  function copyValue(key: string, val: string) {
    void navigator.clipboard?.writeText(val).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1800);
    });
  }

  // Case 1: Customer has not provisioned Cloudflare BYOC yet -> warm prominent CTA to 60s Wizard
  if (!d1Ready) {
    return (
      <div className="byoc-empty-state" style={{ maxWidth: 520 }}>
        <div
          style={{
            width: 58,
            height: 58,
            borderRadius: 18,
            background: "var(--accent-tint)",
            color: "var(--accent)",
            display: "grid",
            placeItems: "center",
          }}
        >
          <IconCloud size={28} />
        </div>
        <h1 style={{ fontSize: 22, margin: 0 }}>{t("byocmail.notReadyTitle")}</h1>
        <p className="muted" style={{ margin: 0, lineHeight: 1.6 }}>
          {t("byocmail.notReadyDesc")}
        </p>
        <div className="row wrap" style={{ gap: 10, justifyContent: "center", marginTop: 6 }}>
          <Link to="/onboarding" className="btn primary wizard-cta">
            <IconSparkles size={16} />
            <span>{t("byocmail.startSetupBtn")} →</span>
          </Link>
          <Link to="/console/byoc" className="btn">
            {t("console.title")}
          </Link>
        </div>
      </div>
    );
  }

  // Case 2: Customer chose Zero-Retention Ephemeral mode -> direct standalone node launcher
  if (!hasManagedToken) {
    return (
      <div className="byoc-empty-state" style={{ maxWidth: 520 }}>
        <div
          style={{
            width: 58,
            height: 58,
            borderRadius: 18,
            background: "var(--ok-tint)",
            color: "var(--ok)",
            display: "grid",
            placeItems: "center",
          }}
        >
          <IconCheckCircle size={28} />
        </div>
        <h1 style={{ fontSize: 22, margin: 0 }}>{t("byocmail.ephemeralTitle")}</h1>
        <p className="muted" style={{ margin: 0, lineHeight: 1.6 }}>
          {t("byocmail.ephemeralDesc")}
        </p>
        <div className="row wrap" style={{ gap: 10, justifyContent: "center", marginTop: 6 }}>
          {byoc?.customDomain ? (
            <a
              href={`https://${byoc.customDomain}`}
              target="_blank"
              rel="noreferrer"
              className="btn primary wizard-cta"
            >
              {t("onboard.openStandaloneNode")} (mail.{byoc.primaryDomain ?? ""}) ↗
            </a>
          ) : null}
          <Link to="/onboarding" className="btn">
            {t("console.launch60s")}
          </Link>
        </div>
      </div>
    );
  }

  const primaryAddr = byoc?.primaryAlias ?? `hello@${byoc?.primaryDomain ?? "yourdomain.com"}`;

  return (
    <>
      {toast ? (
        <div className="banner ok" style={{ borderRadius: 0, borderLeft: 0, borderRight: 0, borderTop: 0 }}>
          <span>{toast}</span>
          <button type="button" className="ghost small" onClick={() => setToast(null)}>
            ✕
          </button>
        </div>
      ) : null}

      <div className={`byoc-split${selectedId ? " has-selection" : ""}`}>
        {/* LEFT PANE: Gmail-Style Message List */}
        <section className="byoc-list-pane" aria-label="Messages">
          <div className="byoc-list-toolbar">
            <div className="row" style={{ gap: 8 }}>
              <b style={{ fontSize: 15 }}>
                {folder === "inbox"
                  ? t("byocmail.navInbox")
                  : folder === "unread"
                    ? t("byocmail.navUnread")
                    : folder === "starred"
                      ? t("byocmail.navStarred")
                      : folder === "archived"
                        ? t("byocmail.navArchived")
                        : t("byocmail.navTrash")}
              </b>
              <span className="pill">{items.length}</span>
            </div>
            <div className="row" style={{ gap: 4 }}>
              <button
                type="button"
                className="icon-btn"
                aria-label={t("common.refresh")}
                title={t("common.refresh")}
                onClick={() => void loadList()}
              >
                <IconRefresh size={17} />
              </button>
              <button
                type="button"
                className="tonal small"
                disabled={sendingTest}
                onClick={() => void handleSendTest()}
              >
                <IconSent size={14} />
                <span>{sendingTest ? "..." : t("byocmail.sendTestBtn")}</span>
              </button>
            </div>
          </div>

          {error ? (
            <div style={{ padding: 16 }}>
              <div className="banner error">{error}</div>
            </div>
          ) : loading ? (
            <SkeletonList rows={6} />
          ) : items.length === 0 ? (
            <div className="byoc-empty-state">
              <div
                style={{
                  width: 52,
                  height: 52,
                  borderRadius: 16,
                  background: "var(--accent-tint)",
                  color: "var(--accent)",
                  display: "grid",
                  placeItems: "center",
                }}
              >
                <IconInbox size={24} />
              </div>
              <h2 style={{ fontSize: 18, margin: 0 }}>{t("byocmail.emptyTitle")}</h2>
              <p className="muted" style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55 }}>
                {t("byocmail.emptyDesc", { address: primaryAddr })}
              </p>
              <div className="row wrap" style={{ gap: 8, justifyContent: "center" }}>
                <button
                  type="button"
                  className="primary"
                  disabled={sendingTest}
                  onClick={() => void handleSendTest()}
                >
                  <IconSent size={15} />
                  <span>{sendingTest ? t("byocmail.sendingTest") : t("byocmail.sendTestBtn")}</span>
                </button>
                <button
                  type="button"
                  className="tonal"
                  onClick={() => copyValue("addr", primaryAddr)}
                >
                  {copiedKey === "addr" ? t("onboard.copiedAddress") : primaryAddr}
                </button>
              </div>
            </div>
          ) : (
            <div>
              {items.map((m) => {
                const displayFrom = m.senderName || m.sender;
                const initial = (displayFrom[0] || "M").toUpperCase();
                const avClass = `byoc-av c${avatarColorIndex(m.sender)}`;
                const isSel = selectedId === m.id;
                return (
                  <div
                    key={m.id}
                    role="button"
                    tabIndex={0}
                    className={`byoc-msg-row${!m.isRead ? " is-unread" : ""}${isSel ? " is-selected" : ""}`}
                    onClick={() => void openMessage(m.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        void openMessage(m.id);
                      }
                    }}
                  >
                    <span className={avClass} aria-hidden="true">
                      {initial}
                    </span>

                    <div className="byoc-msg-main">
                      <div className="byoc-msg-sender">{displayFrom}</div>
                      <div className="byoc-msg-subj">{m.subject}</div>
                      <div className="byoc-msg-prev">{m.preview}</div>
                      {m.otpCode ? (
                        <div style={{ marginTop: 4 }}>
                          <span className="pill ready" style={{ fontFamily: "var(--mono)", fontWeight: 700 }}>
                            OTP: {m.otpCode}
                          </span>
                        </div>
                      ) : null}
                    </div>

                    <div className="stack" style={{ alignItems: "flex-end", gap: 6 }}>
                      <span className="faint" style={{ fontSize: 11.5, whiteSpace: "nowrap" }}>
                        {formatShortTime(m.receivedAt)}
                      </span>
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ color: m.starred ? "var(--warn)" : "var(--faint)", margin: "-6px -8px -6px 0" }}
                        aria-label="Star"
                        onClick={(e) => {
                          e.stopPropagation();
                          void patchSelected(m.id, { starred: !m.starred });
                        }}
                      >
                        <IconStar size={15} fill={m.starred ? "currentColor" : "none"} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* RIGHT PANE: Clean Spacious Gmail-Grade Reading View */}
        <section className="byoc-reader-pane" aria-label="Message reader">
          {!selectedId ? (
            <div className="byoc-empty-state">
              <div
                style={{
                  width: 54,
                  height: 54,
                  borderRadius: 16,
                  background: "var(--sunken)",
                  color: "var(--muted)",
                  display: "grid",
                  placeItems: "center",
                }}
              >
                <IconInbox size={25} />
              </div>
              <h2 style={{ fontSize: 17, margin: 0 }}>{t("byocmail.selectPromptTitle")}</h2>
              <p className="muted" style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55 }}>
                {t("byocmail.selectPromptDesc")}
              </p>
            </div>
          ) : detailLoading || !detail ? (
            <SkeletonList rows={4} />
          ) : (
            <>
              <div className="byoc-reader-bar">
                <div className="row" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => {
                      setSelectedId(null);
                      setDetail(null);
                    }}
                  >
                    <IconArrowLeft size={16} />
                    <span>{t("byocmail.backToList")}</span>
                  </button>
                </div>

                <div className="row wrap" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="tonal small"
                    disabled={aiBusy}
                    onClick={() => void runAiSummary(detail.id)}
                  >
                    <IconSparkles size={15} />
                    <span>{aiBusy ? t("byocmail.aiSummarizing") : t("byocmail.aiSummarize")}</span>
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => void patchSelected(detail.id, { starred: !detail.starred })}
                  >
                    <IconStar
                      size={15}
                      style={{ color: detail.starred ? "#d97706" : undefined }}
                      fill={detail.starred ? "currentColor" : "none"}
                    />
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => void patchSelected(detail.id, { isRead: false })}
                  >
                    {t("byocmail.markUnread")}
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => void patchSelected(detail.id, { archived: !detail.archived })}
                  >
                    <IconArchive size={15} />
                    <span>{detail.archived ? t("byocmail.unarchive") : t("byocmail.archive")}</span>
                  </button>
                  {detail.trashed ? (
                    <>
                      <button
                        type="button"
                        className="ghost small"
                        onClick={() => void patchSelected(detail.id, { trashed: false })}
                      >
                        {t("byocmail.restore")}
                      </button>
                      <button
                        type="button"
                        className="danger small"
                        onClick={() => void deleteForever(detail.id)}
                      >
                        <IconTrash size={15} />
                        <span>{t("byocmail.deleteForever")}</span>
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="ghost small"
                      onClick={() => void patchSelected(detail.id, { trashed: true })}
                    >
                      <IconTrash size={15} />
                      <span>{t("byocmail.moveToTrash")}</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="byoc-reader-body">
                <div className="stack" style={{ gap: 10 }}>
                  <h1 style={{ fontSize: 21, lineHeight: 1.3, margin: 0 }}>{detail.subject}</h1>
                  <div className="row spread wrap" style={{ gap: 10 }}>
                    <div className="row" style={{ gap: 10 }}>
                      <span className={`byoc-av c${avatarColorIndex(detail.sender)}`}>
                        {((detail.senderName || detail.sender)[0] || "M").toUpperCase()}
                      </span>
                      <div className="stack" style={{ gap: 1 }}>
                        <b style={{ fontSize: 14 }}>
                          {detail.senderName ? `${detail.senderName} <${detail.sender}>` : detail.sender}
                        </b>
                        <span className="muted" style={{ fontSize: 12.5 }}>
                          → {detail.recipient}
                        </span>
                      </div>
                    </div>
                    <span className="faint" style={{ fontSize: 12.5 }}>
                      {new Date(detail.receivedAt).toLocaleString()}
                    </span>
                  </div>
                </div>

                {/* Automatic OTP Verification Banner */}
                {detail.otpCode ? (
                  <div className="byoc-otp-strip">
                    <div className="stack" style={{ gap: 2 }}>
                      <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--ok)" }}>
                        {t("byocmail.otpBanner")}
                      </span>
                      <span className="byoc-otp-code">{detail.otpCode}</span>
                    </div>
                    <button
                      type="button"
                      className="primary small"
                      onClick={() => copyValue("otp", detail.otpCode!)}
                    >
                      {copiedKey === "otp" ? t("onboard.copiedAddress") : t("byocmail.copyOtp")}
                    </button>
                  </div>
                ) : null}

                {/* Dual-Brain AI Summary Panel */}
                {aiSummary ? (
                  <div className="byoc-ai-box">
                    <div className="row spread wrap" style={{ gap: 8 }}>
                      <b className="row" style={{ gap: 6, color: "var(--accent)", fontSize: 13.5 }}>
                        <IconSparkles size={15} />
                        <span>{t("byocmail.aiSummarize")}</span>
                      </b>
                      <span className="faint" style={{ fontSize: 11.5 }}>{aiSummary.provider}</span>
                    </div>
                    <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55 }}>{aiSummary.summary}</p>
                    {aiSummary.keyPoints.length > 0 ? (
                      <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13.5, lineHeight: 1.5 }}>
                        {aiSummary.keyPoints.map((pt) => (
                          <li key={pt}>{pt}</li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ) : null}

                {/* Sandboxed HTML or Clean Text Body */}
                {detail.htmlBody ? (
                  <div className="stack" style={{ gap: 10 }}>
                    {!allowRemoteImages ? (
                      <div>
                        <button
                          type="button"
                          className="ghost small"
                          onClick={() => void openMessage(detail.id, true)}
                        >
                          {t("byocmail.loadImages")}
                        </button>
                      </div>
                    ) : null}
                    <MessageHtml html={detail.htmlBody} allowRemoteImages={allowRemoteImages} />
                  </div>
                ) : (
                  <pre
                    style={{
                      margin: 0,
                      padding: 18,
                      borderRadius: 14,
                      background: "var(--sunken)",
                      border: "1px solid var(--border-soft)",
                      whiteSpace: "pre-wrap",
                      fontFamily: "var(--sans)",
                      fontSize: 14.5,
                      lineHeight: 1.65,
                    }}
                  >
                    {detail.textBody || detail.preview}
                  </pre>
                )}
              </div>
            </>
          )}
        </section>
      </div>

      {/* Create Domain Alias Modal */}
      {aliasModalOpen ? (
        <Modal title={t("byocmail.addAliasBtn")} onClose={() => setAliasModalOpen(false)}>
          <form onSubmit={(e) => void handleCreateAlias(e)} className="stack" style={{ gap: 14 }}>
            <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
              {t("byocmail.aliasHint")}
            </p>
            <div className="prefix-input-group">
              <input
                type="text"
                placeholder={t("byocmail.aliasPlaceholder")}
                value={newAliasLocal}
                onChange={(e) => setNewAliasLocal(e.target.value)}
                autoFocus
                required
              />
              <span className="prefix-input-suffix">@{byoc?.primaryDomain ?? "domain.com"}</span>
            </div>
            <input
              type="text"
              placeholder={t("byocmail.aliasLabelPlaceholder")}
              value={newAliasLabel}
              onChange={(e) => setNewAliasLabel(e.target.value)}
            />
            {aliasErr ? <div className="banner error">{aliasErr}</div> : null}
            <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="ghost" onClick={() => setAliasModalOpen(false)}>
                {t("common.cancel")}
              </button>
              <button type="submit" className="primary" disabled={aliasBusy || !newAliasLocal.trim()}>
                <IconAlias size={15} />
                <span>{aliasBusy ? t("common.working") : t("byocmail.aliasCreateSubmit")}</span>
              </button>
            </div>
          </form>
        </Modal>
      ) : null}
    </>
  );
}
