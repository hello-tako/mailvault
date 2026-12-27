import { useState } from "react";
import { api, ApiClientError } from "../../lib/api";
import { relativeTime } from "../../lib/format";
import { t } from "../../lib/i18n";
import { registerPasskey, removePasskey } from "../../lib/passkeys";
import { useAsync } from "../../lib/useAsync";
import { ConfirmDialog, ErrorBanner, Loading } from "../../components/ui";

export function PasskeysCard() {
  const { data, error, loading, reload } = useAsync(() => api.securityStatus(), []);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [removingKey, setRemovingKey] = useState<{ id: string; label: string } | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const supported = typeof window !== "undefined" && "PublicKeyCredential" in window;

  async function add() {
    setBusy(true);
    setStatus(null);
    try {
      await registerPasskey();
      setStatus({ tone: "ok", text: t("set.passRegistered") });
      reload();
    } catch (e) {
      setStatus({
        tone: "error",
        text: e instanceof ApiClientError ? e.message : e instanceof Error ? e.message : t("set.requestFailed"),
      });
    } finally {
      setBusy(false);
    }
  }

  async function drop() {
    if (!removingKey || busy) return;
    setBusy(true);
    setRemoveError(null);
    setStatus(null);
    try {
      await removePasskey(removingKey.id);
      setRemovingKey(null);
      setRemoveError(null);
      setStatus({ tone: "ok", text: t("set.passRemoved") });
      reload();
    } catch (e) {
      setRemoveError(
        e instanceof ApiClientError ? e.message : e instanceof Error ? e.message : t("set.requestFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card stack">
      <div>
        <h2 className="t-lg">{t("set.passTitle")}</h2>
        <p className="muted mt-4 mb-0 ml-0 mr-0 t-sm">{t("set.passIntro")}</p>
      </div>

      {loading && !data ? (
        <Loading />
      ) : (
        <>
          {error ? <ErrorBanner message={error} /> : null}
          {data && data.passkeys.length > 0 ? (
            <ul className="msg-list">
              {data.passkeys.map((p) => (
                <li key={p.id} className="entity">
                  <div className="entity-summary">
                    <div className="entity-id">
                      <div className="entity-name">{p.deviceLabel || t("set.passWord")}</div>
                      <div className="entity-facts">
                        <span>{t("set.added", { at: relativeTime(p.createdAt) })}</span>
                        <span>
                          {p.lastUsedAt
                            ? t("set.lastUsed", { at: relativeTime(p.lastUsedAt) })
                            : t("set.neverUsed")}
                        </span>
                        {p.transports?.length ? <span>{p.transports.join(", ")}</span> : null}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="ghost small"
                      disabled={busy}
                      onClick={() => {
                        setRemoveError(null);
                        setRemovingKey({ id: p.id, label: p.deviceLabel || t("set.passWord") });
                      }}
                    >
                      {t("common.remove")}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : !error ? (
            <div className="banner">{t("set.passNone")}</div>
          ) : null}

          {status ? (
            <div
              className={`banner ${status.tone === "ok" ? "ok" : "error"}`}
              role={status.tone === "error" ? "alert" : "status"}
            >
              {status.text}
            </div>
          ) : null}

          <div className="row wrap">
            <button type="button" className="primary small" disabled={busy || !supported} onClick={() => void add()}>
              {t(data?.passkeys.length ? "set.passAddAnother" : "set.passRegister")}
            </button>
          </div>

          {!supported ? <p className="faint t-xs m-0">{t("set.passUnsupported")}</p> : null}
          {data?.rpId ? (
            <p className="faint t-xs m-0">
              {t("set.passBoundA")}
              <span className="addr">{data.rpId}</span>
              {t("set.passBoundB")}
            </p>
          ) : null}
        </>
      )}

      {removingKey ? (
        <ConfirmDialog
          title={`${t("common.remove")} ${t("set.passWord").toLowerCase()}?`}
          confirmLabel={t("common.remove")}
          description={
            <>
              <div>
                {t("common.remove")} <strong>{removingKey.label}</strong>? You will no longer be
                able to use this passkey to authorize sensitive actions.
              </div>
              {removeError ? (
                <div className="mt-10">
                  <ErrorBanner message={removeError} />
                </div>
              ) : null}
            </>
          }
          onConfirm={() => void drop()}
          onClose={() => {
            setRemovingKey(null);
            setRemoveError(null);
          }}
        />
      ) : null}
    </div>
  );
}
