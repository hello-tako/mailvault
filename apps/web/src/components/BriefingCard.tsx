import { useCallback, useEffect, useState } from "react";
import type { BriefingDigest, BriefingSection, BriefingSettings } from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { t } from "../lib/i18n";
import { Link, navigate } from "../lib/router";
import { IconChevronDown, IconChevronUp, IconSun } from "./Icons";

/**
 * The daily briefing (M4), written by the server in the language the owner chose for it
 * (VI/JA/EN — independent of the app's language). Two shapes:
 * - `strip`: one hairline line above the inbox list, only while today's briefing is unseen;
 *   it opens in place and "Hide for today" marks it seen.
 * - `panel`: the full card at the top of the ledger, with "Write it now" when there is none.
 */
export function BriefingCard({ variant, forceOpen = false }: { variant: "strip" | "panel"; forceOpen?: boolean }) {
  const [digest, setDigest] = useState<BriefingDigest | null>(null);
  const [settings, setSettings] = useState<BriefingSettings | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(forceOpen || variant === "panel");
  const [busy, setBusy] = useState(false);
  const [hidden, setHidden] = useState(false);
  // Why the panel has nothing to show: the briefing could not be read, or writing one failed.
  // Without these the panel claimed "today's briefing arrives at 07:30" after a failed load
  // and "Write it now" did nothing visible when the server refused.
  const [loadFailed, setLoadFailed] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    api
      .briefing()
      .then((r) => {
        if (!live) return;
        setDigest(r.digest);
        setSettings(r.settings);
        setLoadFailed(false);
      })
      .catch(() => live && setLoadFailed(true))
      .finally(() => live && setLoaded(true));
    return () => {
      live = false;
    };
  }, [attempt]);

  const generate = useCallback(async () => {
    setBusy(true);
    setGenError(null);
    try {
      const r = await api.briefingGenerate();
      setDigest(r.digest);
      setSettings(r.settings);
      setLoadFailed(false);
      setOpen(true);
    } catch (e) {
      // The panel keeps its previous digest and says why nothing new appeared.
      setGenError(e instanceof ApiClientError ? e.message : t("brief.genFail"));
    } finally {
      setBusy(false);
    }
  }, []);

  const hide = useCallback(() => {
    setHidden(true);
    void api.briefingSeen().catch(() => undefined);
  }, []);

  if (variant === "strip") {
    if (!loaded || hidden || !digest || (digest.seen && !forceOpen) || settings?.enabled === false) return null;
    return (
      <section className={`briefing-strip${open ? " is-open" : ""}`} aria-label={t("brief.title")} data-briefing="strip">
        <div className="briefing-strip-row">
          <button
            type="button"
            className="briefing-strip-toggle"
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
          >
            <IconSun size={15} />
            <span className="briefing-strip-label">{t("brief.title")}</span>
            <span className="briefing-strip-head" lang={digest.lang}>
              {digest.headline}
            </span>
            {open ? <IconChevronUp size={14} /> : <IconChevronDown size={14} />}
          </button>
          <button type="button" className="ghost small" onClick={hide}>
            {t("brief.hideToday")}
          </button>
        </div>
        {open ? <BriefingSections digest={digest} /> : null}
      </section>
    );
  }

  return (
    <section className="briefing-panel" aria-label={t("brief.title")} data-briefing="panel">
      <header className="briefing-panel-head">
        <div className="briefing-panel-title">
          <IconSun size={16} />
          <h2>{t("brief.title")}</h2>
          {digest ? (
            <span className="briefing-panel-head-text" lang={digest.lang}>
              {digest.headline}
            </span>
          ) : loaded && loadFailed ? (
            <span className="muted" role="alert">
              {t("brief.loadFail")}{" "}
              <button type="button" className="briefing-retry" onClick={() => setAttempt((n) => n + 1)}>
                {t("common.retry")}
              </button>
            </span>
          ) : loaded ? (
            <span className="muted">
              {settings?.enabled === false
                ? t("brief.off")
                : t("brief.none", { time: settings?.time ?? "07:30" })}
            </span>
          ) : null}
        </div>
        <div className="row g-6">
          <Link to="/settings/notifications" className="btn ghost small">
            {t("brief.settings")}
          </Link>
          <button type="button" className="small" disabled={busy} onClick={() => void generate()}>
            {busy ? t("common.working") : digest ? t("brief.regenerate") : t("brief.writeNow")}
          </button>
        </div>
      </header>
      {genError ? (
        <p className="briefing-error" role="alert">
          {genError}
        </p>
      ) : null}
      {digest && open ? <BriefingSections digest={digest} /> : null}
    </section>
  );
}

function BriefingSections({ digest }: { digest: BriefingDigest }) {
  const sections = digest.sections.filter((s) => s.items.length > 0);
  if (sections.length === 0) return null;
  return (
    <div className="briefing-sections" lang={digest.lang}>
      {sections.map((s) => (
        <BriefingSectionView key={s.id} section={s} />
      ))}
    </div>
  );
}

function BriefingSectionView({ section }: { section: BriefingSection }) {
  return (
    <div className="briefing-sec" data-section={section.id}>
      <h3>{section.title}</h3>
      <ul>
        {section.items.map((item, i) => {
          const to = item.messageId ? `/messages/${encodeURIComponent(item.messageId)}` : (item.href ?? null);
          return (
            <li key={`${section.id}-${i}`}>
              {to ? (
                <a
                  href={`#${to}`}
                  onClick={(e) => {
                    e.preventDefault();
                    navigate(to);
                  }}
                >
                  <span className="briefing-item-title">{item.title}</span>
                  {item.detail ? <span className="briefing-item-detail">{item.detail}</span> : null}
                  {item.badge ? <span className="briefing-item-badge">{item.badge}</span> : null}
                </a>
              ) : (
                <span>
                  <span className="briefing-item-title">{item.title}</span>
                  {item.detail ? <span className="briefing-item-detail">{item.detail}</span> : null}
                </span>
              )}
            </li>
          );
        })}
        {section.more > 0 ? <li className="briefing-more">+{section.more}</li> : null}
      </ul>
    </div>
  );
}
