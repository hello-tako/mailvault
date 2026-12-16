import { useEffect, useState } from "react";
import type { AiGenerationMode } from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { t } from "../lib/i18n";
import { useAsync } from "../lib/useAsync";

type Banner = { tone: "ok" | "error"; text: string } | null;

type ProbeReport = {
  workersAi: { ok: boolean; configured: boolean; model: string; latencyMs: number; detail: string };
  fptFactory: { ok: boolean; configured: boolean; model: string; latencyMs: number; detail: string };
  typesafeJev: { ok: boolean; configured: boolean; model: string; latencyMs: number; detail: string };
};

export function AiEngineCard() {
  const { data, reload } = useAsync(() => api.aiStatus(), []);
  const [generationMode, setGenerationMode] = useState<AiGenerationMode>("parallel");
  const [fptBaseUrl, setFptBaseUrl] = useState("https://token-api.fpt.ai/v1");
  const [fptModel, setFptModel] = useState("DeepSeek-V4.1-Flash-1214");
  const [fptApiKey, setFptApiKey] = useState("");
  const [decisionEnabled, setDecisionEnabled] = useState(true);
  const [autoTriageInbound, setAutoTriageInbound] = useState(true);
  const [typesafeBaseUrl, setTypesafeBaseUrl] = useState("https://api.typesafe.ai/v1/systemone");
  const [typesafeModel, setTypesafeModel] = useState("jev-latest");
  const [typesafeApiKey, setTypesafeApiKey] = useState("");
  const [probe, setProbe] = useState<ProbeReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<Banner>(null);

  useEffect(() => {
    if (!data) return;
    setGenerationMode(data.generationMode);
    setFptBaseUrl(data.fptBaseUrl);
    setFptModel(data.fptModel);
    setDecisionEnabled(data.decisionEnabled);
    setAutoTriageInbound(data.autoTriageInbound);
    setTypesafeBaseUrl(data.typesafeBaseUrl);
    setTypesafeModel(data.typesafeModel);
  }, [data]);

  async function save() {
    setBusy(true);
    setBanner(null);
    try {
      await api.updateAiConfig({
        generationMode,
        fptBaseUrl: fptBaseUrl.trim(),
        fptModel: fptModel.trim(),
        ...(fptApiKey.trim() ? { fptApiKey: fptApiKey.trim() } : {}),
        decisionEnabled,
        autoTriageInbound,
        typesafeBaseUrl: typesafeBaseUrl.trim(),
        typesafeModel: typesafeModel.trim(),
        ...(typesafeApiKey.trim() ? { typesafeApiKey: typesafeApiKey.trim() } : {}),
      });
      setFptApiKey("");
      setTypesafeApiKey("");
      setBanner({ tone: "ok", text: t("ai.savedOk") });
      reload();
    } catch (err) {
      setBanner({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("common.error"),
      });
    } finally {
      setBusy(false);
    }
  }

  async function testEngines() {
    setBusy(true);
    setBanner(null);
    try {
      const report = await api.testAiEngines();
      setProbe(report);
    } catch (err) {
      setBanner({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("common.error"),
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card mt">
      <h2 style={{ marginTop: 0 }}>{t("ai.cardTitle")}</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        {t("ai.cardIntro")}
      </p>

      <div className="row wrap" style={{ gap: 8, marginBottom: 12 }}>
        <span className={`pill ${data?.workersAiAvailable ? "ready" : "neutral"}`}>
          Workers AI: {data?.workersAiAvailable ? "OK" : "Off"}
        </span>
        <span className={`pill ${data?.fptConfigured ? "ready" : "neutral"}`}>
          FPT AI Factory: {data?.fptConfigured ? (data.fptKeyHint ?? "Configured") : "Unset"}
        </span>
        <span className={`pill ${data?.typesafeConfigured ? "ready" : "accent"}`}>
          TypeSafe Jev: {data?.typesafeConfigured ? (data.typesafeKeyHint ?? "Configured") : "Calibrated Fallback"}
        </span>
      </div>

      <div className="stack" style={{ gap: 10 }}>
        <label className="stack" style={{ gap: 4 }}>
          <b>{t("ai.modeLabel")}</b>
          <select
            value={generationMode}
            onChange={(e) => setGenerationMode(e.target.value as AiGenerationMode)}
          >
            <option value="parallel">{t("ai.modeParallel")}</option>
            <option value="fpt-primary">{t("ai.modeFptPrimary")}</option>
            <option value="workers-primary">{t("ai.modeWorkersPrimary")}</option>
            <option value="fpt-only">{t("ai.modeFptOnly")}</option>
            <option value="workers-only">{t("ai.modeWorkersOnly")}</option>
          </select>
        </label>

        <div className="row wrap" style={{ gap: 8 }}>
          <input
            type="url"
            aria-label={t("ai.fptUrlLabel")}
            placeholder={t("ai.fptUrlLabel")}
            value={fptBaseUrl}
            onChange={(e) => setFptBaseUrl(e.target.value)}
            style={{ flex: 1, minWidth: 220 }}
          />
          <input
            type="text"
            list="fpt-model-presets"
            aria-label={t("ai.fptModelLabel")}
            placeholder={t("ai.fptModelLabel")}
            value={fptModel}
            onChange={(e) => setFptModel(e.target.value)}
            style={{ flex: 1, minWidth: 190 }}
          />
          <datalist id="fpt-model-presets">
            <option value="DeepSeek-V4.1-Flash-1214">DeepSeek V4.1 Flash 1214 (50% OFF - 552B MoE, ~940ms)</option>
            <option value="VN:DeepSeek-V4.1-Flash">VN:DeepSeek V4.1 Flash (50% OFF - Vietnam 20M TPM)</option>
            <option value="Alibaba:Deepseek-V4-Pro-0813">DeepSeek V4 Pro 0813 (1.6T Flagship Reasoning)</option>
            <option value="GLM-5.3-Flash">GLM 5.3 Flash (Ultra-Low Cost 1M Context)</option>
            <option value="gemma-4-26B-A4B-it">Gemma 4 26B A4B (Fast Vietnam VLM)</option>
            <option value="Qwen3.8-27B">Qwen 3.8 27B (Vietnam 262K Context)</option>
          </datalist>
          <input
            type="password"
            aria-label={t("ai.fptKeyLabel")}
            placeholder={
              data?.fptKeyHint
                ? `${t("ai.fptKeyLabel")} (${data.fptKeyHint})`
                : t("ai.fptKeyLabel")
            }
            value={fptApiKey}
            onChange={(e) => setFptApiKey(e.target.value)}
            style={{ flex: 1, minWidth: 190 }}
          />
        </div>

        <div style={{ marginTop: 8, paddingTop: 10, borderTop: "1px solid var(--border)" }}>
          <b>{t("ai.jevTitle")}</b>
          <div className="row wrap" style={{ gap: 14, marginTop: 8, marginBottom: 8 }}>
            <label className="row" style={{ gap: 6 }}>
              <input
                type="checkbox"
                checked={decisionEnabled}
                onChange={(e) => setDecisionEnabled(e.target.checked)}
              />
              <span>{t("ai.jevEnable")}</span>
            </label>
            <label className="row" style={{ gap: 6 }}>
              <input
                type="checkbox"
                checked={autoTriageInbound}
                onChange={(e) => setAutoTriageInbound(e.target.checked)}
              />
              <span>{t("ai.jevAutoTriage")}</span>
            </label>
          </div>

          <div className="row wrap" style={{ gap: 8 }}>
            <input
              type="url"
              aria-label={t("ai.jevUrlLabel")}
              placeholder={t("ai.jevUrlLabel")}
              value={typesafeBaseUrl}
              onChange={(e) => setTypesafeBaseUrl(e.target.value)}
              style={{ flex: 1, minWidth: 220 }}
            />
            <input
              type="text"
              aria-label={t("ai.jevModelLabel")}
              placeholder={t("ai.jevModelLabel")}
              value={typesafeModel}
              onChange={(e) => setTypesafeModel(e.target.value)}
              style={{ minWidth: 140 }}
            />
            <input
              type="password"
              aria-label={t("ai.jevKeyLabel")}
              placeholder={
                data?.typesafeKeyHint
                  ? `${t("ai.jevKeyLabel")} (${data.typesafeKeyHint})`
                  : t("ai.jevKeyLabel")
              }
              value={typesafeApiKey}
              onChange={(e) => setTypesafeApiKey(e.target.value)}
              style={{ flex: 1, minWidth: 190 }}
            />
          </div>
        </div>
      </div>

      {probe ? (
        <ul className="device-list" style={{ marginTop: 12 }}>
          {(
            [
              ["Cloudflare Workers AI", probe.workersAi],
              ["FPT AI Factory", probe.fptFactory],
              ["TypeSafe AI Jev", probe.typesafeJev],
            ] as const
          ).map(([label, item]) => (
            <li key={label}>
              <span className={`pill ${item.ok ? "ready" : item.configured ? "error" : "neutral"}`}>
                {item.ok ? "OK" : item.configured ? "ERR" : "OFF"}
              </span>
              <b>{label}</b>
              <span className="addr faint">
                {item.model} ({item.latencyMs}ms) - {item.detail}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {banner ? (
        <div
          className={`banner ${banner.tone === "ok" ? "ok" : "error"}`}
          style={{ marginTop: 12 }}
        >
          {banner.text}
        </div>
      ) : null}

      <div className="row wrap" style={{ gap: 8, marginTop: 12 }}>
        <button type="button" className="primary" disabled={busy} onClick={() => void save()}>
          {t("ai.saveBtn")}
        </button>
        <button type="button" className="small" disabled={busy} onClick={() => void testEngines()}>
          {t("ai.testBtn")}
        </button>
      </div>
    </div>
  );
}
