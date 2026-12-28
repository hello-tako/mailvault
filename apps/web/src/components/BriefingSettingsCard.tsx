import { useEffect, useState } from "react";
import type { BriefingLang, BriefingSettings } from "@mailvault/shared";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { ErrorBanner, Field, SectionCard, Switch } from "./ui";

const LANG_LABEL: Record<BriefingLang, string> = { vi: "Tiếng Việt", ja: "日本語", en: "English" };

/**
 * When and how the daily briefing arrives. The in-app card is always on while the briefing
 * is; push and email are opt-in. The time is saved with this device's UTC offset, the same
 * way quiet hours are, so travel is a matter of saving again.
 */
export function BriefingSettingsCard() {
  const [s, setS] = useState<BriefingSettings | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    api
      .briefingSettings()
      .then(setS)
      .catch((e: unknown) => setStatus({ tone: "error", text: e instanceof Error ? e.message : t("common.error") }));
  }, []);

  const patch = (p: Partial<BriefingSettings>) => {
    setS((cur) => (cur ? { ...cur, ...p } : cur));
    setDirty(true);
    setStatus(null);
  };

  const save = async () => {
    if (!s) return;
    setBusy(true);
    try {
      const next = await api.briefingSettingsSave({ ...s, tzOffsetMin: -new Date().getTimezoneOffset() });
      setS(next);
      setDirty(false);
      setStatus({ tone: "ok", text: t("common.saved") });
    } catch (e) {
      setStatus({ tone: "error", text: e instanceof Error ? e.message : t("common.saveFail") });
    } finally {
      setBusy(false);
    }
  };

  return (
    <SectionCard
      title={t("brief.settingsTitle")}
      description={t("brief.settingsIntro")}
      actions={
        <button type="button" className="small" disabled={!dirty || busy || !s} onClick={() => void save()}>
          {busy ? t("common.working") : t("common.save")}
        </button>
      }
    >
      {s ? (
        <div className="stack g-12 briefing-settings" data-testid="briefing-settings">
          <Switch checked={s.enabled} onChange={(v) => patch({ enabled: v })} label={t("brief.enabled")} hint={t("brief.enabledHint")} />
          <div className="briefing-settings-row">
            <Field label={t("brief.time")}>
              {({ id }) => (
                <input id={id} type="time" value={s.time} disabled={!s.enabled} onChange={(e) => patch({ time: e.target.value })} />
              )}
            </Field>
            <Field label={t("brief.lang")} hint={t("brief.langHint")}>
              {({ id, describedBy }) => (
                <select
                  id={id}
                  aria-describedby={describedBy}
                  value={s.lang}
                  disabled={!s.enabled}
                  onChange={(e) => patch({ lang: e.target.value as BriefingLang })}
                >
                  {(["vi", "ja", "en"] as const).map((l) => (
                    <option key={l} value={l}>
                      {LANG_LABEL[l]}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          </div>
          <Switch checked={s.push} disabled={!s.enabled} onChange={(v) => patch({ push: v })} label={t("brief.push")} hint={t("brief.pushHint")} />
          <Switch checked={s.email} disabled={!s.enabled} onChange={(v) => patch({ email: v })} label={t("brief.email")} hint={t("brief.emailHint")} />
        </div>
      ) : null}
      {status?.tone === "error" ? <ErrorBanner message={status.text} /> : null}
      {status?.tone === "ok" ? (
        <p className="field-hint m-0" role="status">
          {status.text}
        </p>
      ) : null}
    </SectionCard>
  );
}
