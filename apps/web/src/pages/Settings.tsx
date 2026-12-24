import { useCallback, useEffect, useState } from "react";
import { api, ApiClientError } from "../lib/api";
import { disablePush, enablePush, pushState, type PushState } from "../lib/push";
import { useAsync } from "../lib/useAsync";
import { LANGS, lang, languageName, setLang, t, type Lang } from "../lib/i18n";
import { THEME_CHOICES, setTheme, themeName, useTheme, type ThemeChoice } from "../lib/theme";
import { insightsOpen, setInsightsOpen } from "../lib/insights";
import { Link } from "../lib/router";
import { IconAuto, IconMoon, IconSun } from "../components/Icons";
import { ErrorBanner } from "../components/ui";
import "../styles/mobile-quiet-signal-account.css";

type Status = { tone: "ok" | "error"; text: string } | null;

const errText = (e: unknown) =>
  e instanceof ApiClientError ? e.message : e instanceof Error ? e.message : t("set.requestFailed");

function readDensity(): "cozy" | "compact" {
  try {
    return localStorage.getItem("mailvault-density") === "compact" ? "compact" : "cozy";
  } catch {
    return "cozy";
  }
}

function AppearanceCard({ controlPlaneOnly }: { controlPlaneOnly: boolean }) {
  const current = lang();
  const { choice } = useTheme();
  const [density, setDensity] = useState<"cozy" | "compact">(readDensity);
  const [insights, setInsights] = useState(() => insightsOpen());

  return (
    <div className="card mobile-settings-section mobile-appearance-section">
      <h2 style={{ fontSize: 17, marginBottom: 4 }}>{t("set.appearanceTitle")}</h2>

      <div className="setting-row">
        <span className="label">
          <b>{t("set.themeTitle")}</b>
          <span className="faint" style={{ fontSize: 13 }}>{t("set.themeHint")}</span>
        </span>
        <div className="seg" role="group" aria-label={t("set.themeLabel")}>
          {THEME_CHOICES.map((c: ThemeChoice) => {
            const Glyph = c === "paper" ? IconSun : c === "graphite" ? IconMoon : IconAuto;
            return (
              <button
                key={c}
                type="button"
                className={choice === c ? "active" : ""}
                onClick={() => setTheme(c)}
              >
                <Glyph size={14} />
                <span>{c === "system" ? t("theme.system") : themeName(c)}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="setting-row">
        <span className="label">
          <b>{t("set.langTitle")}</b>
          <span className="faint" style={{ fontSize: 13 }}>{t("set.langHint")}</span>
        </span>
        <div className="seg" role="group" aria-label={t("set.langLabel")}>
          {LANGS.map((l: Lang) => (
            <button
              key={l}
              type="button"
              className={current === l ? "active" : ""}
              onClick={() => setLang(l)}
            >
              {languageName(l)}
            </button>
          ))}
        </div>
      </div>

      {!controlPlaneOnly ? (
        <>
          <div className="setting-row">
            <span className="label">
              <b>{t("set.density")}</b>
              <span className="faint" style={{ fontSize: 13 }}>
                {t("set.densityCozy")} / {t("set.densityCompact")}
              </span>
            </span>
            <div className="seg" role="group" aria-label={t("set.density")}>
              {(["cozy", "compact"] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  aria-pressed={density === d}
                  className={density === d ? "active" : ""}
                  onClick={() => {
                    try {
                      localStorage.setItem("mailvault-density", d);
                    } catch {
                      /* ignore storage errors */
                    }
                    setDensity(d);
                    window.dispatchEvent(new CustomEvent("mailvault:density-changed"));
                  }}
                >
                  {t(d === "cozy" ? "set.densityCozy" : "set.densityCompact")}
                </button>
              ))}
            </div>
          </div>

          <div className="setting-row">
            <span className="label">
              <b>{t("set.insightsTitle")}</b>
              <span className="faint" style={{ fontSize: 13 }}>{t("set.insightsHint")}</span>
            </span>
            <div className="seg" role="group" aria-label={t("set.insightsLabel")}>
              <button
                type="button"
                className={!insights ? "active" : ""}
                onClick={() => {
                  setInsights(false);
                  setInsightsOpen(false);
                }}
              >
                {t("set.insightsFold")}
              </button>
              <button
                type="button"
                className={insights ? "active" : ""}
                onClick={() => {
                  setInsights(true);
                  setInsightsOpen(true);
                }}
              >
                {t("set.insightsOpen")}
              </button>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}

function NotificationsCard() {
  const [state, setState] = useState<PushState | null>(null);
  const [server, setServer] = useState<{ enabled: boolean; subscriptions: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const [localRes, remoteRes] = await Promise.allSettled([pushState(), api.pushStatus()]);
    if (localRes.status === "fulfilled") setState(localRes.value);
    else setState(null);
    if (remoteRes.status === "fulfilled") setServer(remoteRes.value);
    else setServer(null);
    if (localRes.status === "rejected") {
      setLoadError(errText(localRes.reason));
    } else if (remoteRes.status === "rejected") {
      setLoadError(errText(remoteRes.reason));
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function run(action: () => Promise<{ ok: boolean; message: string }>) {
    setBusy(true);
    setStatus(null);
    try {
      const result = await action();
      setStatus({ tone: result.ok ? "ok" : "error", text: result.message });
      await refresh();
    } catch (e) {
      setStatus({ tone: "error", text: errText(e) });
    } finally {
      setBusy(false);
    }
  }

  const subscribed = !!state?.subscribed;
  const configured = server?.enabled ?? false;
  const unsupported = state?.support === "unsupported";
  const insecure = state?.support === "insecure";
  const denied = state?.permission === "denied";
  const disabledReason =
    loading && !state && !server
      ? t("common.loading")
      : loadError
        ? loadError
        : unsupported
          ? t("push.unsupported")
          : insecure
            ? t("push.insecure")
            : denied
              ? t("push.declined")
              : !configured
                ? t("push.notConfigured")
                : null;

  return (
    <div className="card mobile-settings-section mobile-notifications-section">
      <div className="row spread wrap" style={{ gap: 10 }}>
        <div>
          <h2 style={{ fontSize: 17 }}>{t("set.notifTitle")}</h2>
          <p className="muted" style={{ margin: "4px 0 0", fontSize: 13.5 }}>
            {t("set.notifIntro")}
          </p>
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          {!subscribed ? (
            <button
              type="button"
              className="primary small"
              disabled={busy || Boolean(disabledReason)}
              onClick={() => void run(enablePush)}
            >
              {busy ? t("common.working") : t("set.turnOn")}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="small"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const r = await api.pushTest();
                    return {
                      ok: r.sent > 0,
                      message: r.sent ? t("set.testSent", { n: r.sent }) : t("set.testNone", { skip: "" }),
                    };
                  })
                }
              >
                {t("set.test")}
              </button>
              <button
                type="button"
                className="ghost small"
                disabled={busy}
                onClick={() => void run(disablePush)}
              >
                {t("set.turnOff")}
              </button>
            </>
          )}
        </div>
      </div>

      {!subscribed && disabledReason && !loadError ? (
        <p className="field-hint" style={{ margin: "10px 0 0" }}>
          {disabledReason}
        </p>
      ) : null}

      {loadError ? (
        <div className="mt">
          <ErrorBanner message={loadError} />
        </div>
      ) : null}

      {status ? (
        <div
          className={`banner ${status.tone === "ok" ? "ok" : "error"} mt`}
          role={status.tone === "error" ? "alert" : "status"}
        >
          {status.text}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Clean Personal Settings screen — strictly preferences & personal alerts ONLY.
 * All workspace admin (BYOC, Billing, AI, Team, Security, Domains, Aliases) lives in `/console`.
 */
export function Settings() {
  const { data: session, error: sessionError } = useAsync(() => api.saasSession(), []);
  const controlPlaneOnly = Boolean(session?.controlPlaneOnly);

  return (
    <div className="console-content mobile-account-page mobile-settings-page">
      <div className="page stack" style={{ gap: 16 }}>
        <div className="page-head mobile-account-head">
          <div>
            <h1>{t("set.title")}</h1>
            <p>{t("console.settingsSubtitle")}</p>
          </div>
          <Link to="/console" className="btn small">
            {t("mkt.openConsole")}
          </Link>
        </div>

        {sessionError ? <ErrorBanner message={sessionError} /> : null}
        <AppearanceCard controlPlaneOnly={controlPlaneOnly} />
        {session && !controlPlaneOnly ? <NotificationsCard /> : null}
      </div>
    </div>
  );
}
