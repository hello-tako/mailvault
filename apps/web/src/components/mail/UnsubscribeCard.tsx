import { useEffect, useState } from "react";
import { api, ApiClientError } from "../../lib/api";
import { t } from "../../lib/i18n";

export function UnsubscribeCard({
  messageId,
  url,
  mailto,
  oneClick,
  unsubscribedAt,
}: {
  messageId?: string;
  url: string | null;
  mailto: string | null;
  oneClick: boolean;
  unsubscribedAt?: string | null;
}) {
  const [busy, setBusy] = useState(false);
  const [doneAt, setDoneAt] = useState<string | null>(unsubscribedAt ?? null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDoneAt(unsubscribedAt ?? null);
    setError(null);
  }, [unsubscribedAt, messageId]);

  async function runOneClick() {
    if (!messageId || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.oneClickUnsubscribe(messageId);
      setDoneAt(res.unsubscribedAt);
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : t("common.error"),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card unsubscribe mt">
      <div className="row spread wrap" style={{ gap: 10 }}>
        <div style={{ minWidth: 0 }}>
          <strong>{t("msg.unsubscribe")}</strong>
          <div className="faint" style={{ fontSize: 13 }}>
            {doneAt
              ? t("msg.unsubscribeDone")
              : oneClick
                ? t("msg.unsubscribeOneClick")
                : t("msg.unsubscribeLink")}
          </div>
          {error ? (
            <div className="faint" style={{ color: "var(--danger)", fontSize: 12, marginTop: 4 }}>
              {error}
            </div>
          ) : null}
        </div>
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          {oneClick && url && messageId && !doneAt ? (
            <button
              type="button"
              className="small primary"
              disabled={busy}
              onClick={() => void runOneClick()}
            >
              {busy ? t("common.working") : t("msg.unsubscribeOneClickBtn")}
            </button>
          ) : null}
          {url && (!oneClick || !messageId) && !doneAt ? (
            <a className="btn small primary" href={url} target="_blank" rel="noopener noreferrer nofollow">
              {t("msg.unsubscribeGo")}
            </a>
          ) : null}
          {mailto && !doneAt ? (
            <a className="btn small ghost" href={mailto}>
              {t("msg.unsubscribeMail")}
            </a>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** `List-Unsubscribe` carries `<https://a>`, `<mailto:b>` — either order, sometimes one. */
export function parseUnsubscribe(raw: string | null): { url: string | null; mailto: string | null } {
  const uris = [...(raw ?? "").matchAll(/<\s*([^>\s]+)\s*>/g)].map((m) => m[1] ?? "");
  return {
    url: uris.find((u) => u.startsWith("https://") || u.startsWith("http://")) ?? null,
    mailto: uris.find((u) => u.startsWith("mailto:")) ?? null,
  };
}
