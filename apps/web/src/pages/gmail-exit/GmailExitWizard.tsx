import { useEffect, useMemo, useRef, useState } from "react";
import { api, ApiClientError, type GatewayActivity, type GatewayHealth, type GatewaySetup } from "../../lib/api";
import { relativeTime } from "../../lib/format";
import { t } from "../../lib/i18n";
import { Link, useRoute } from "../../lib/router";
import { useAsync } from "../../lib/useAsync";
import { CopyButton, ErrorBanner, Loading, SectionCard } from "../../components/ui";
import { buildMobileconfig } from "../console/MailAppsCard";
import { failureKey, GOOGLE_LINKS } from "./helpers";
import { ImportPanel } from "./ImportPanel";

/**
 * Settings › Rời Gmail: the guided setup. Pick an address → create an app password → follow
 * the steps for one app (copy buttons on every value) → a live check that the app really
 * signed in (polls the gateway's sign-in audit) → optionally pull old mail across.
 */

type AppId = "gmailApp" | "gmailWeb" | "outlook" | "apple";
const APPS: AppId[] = ["gmailApp", "gmailWeb", "outlook", "apple"];
const STEPS = ["address", "password", "app", "test", "import"] as const;
type StepId = (typeof STEPS)[number];

function errorText(e: unknown): string {
  return e instanceof ApiClientError ? e.message : e instanceof Error ? e.message : t("set.requestFailed");
}

function download(name: string, body: string, type: string) {
  const url = URL.createObjectURL(new Blob([body], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function ValueRow({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  return (
    <div className="gx-val">
      <span className="gx-val-k">{label}</span>
      <span className={`gx-val-v mono${secret ? " is-secret" : ""}`}>{value}</span>
      <CopyButton text={secret ? value.replace(/\s+/g, "") : value} small />
    </div>
  );
}

export function GmailExitWizard() {
  const { query } = useRoute();
  const setupQ = useAsync(() => api.gatewaySetup(), []);
  const aliasesQ = useAsync(() => api.listAliases(undefined, "active"), []);
  const [step, setStep] = useState<StepId>(query.get("step") === "import" ? "import" : "address");
  const [aliasId, setAliasId] = useState("");
  const [app, setApp] = useState<AppId>("gmailApp");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ id: string; secret: string; address: string } | null>(null);

  const aliases = aliasesQ.data?.items ?? [];
  const chosenId = aliasId || aliases[0]?.id || "";
  const chosen = aliases.find((a) => a.id === chosenId) ?? null;
  const setup: GatewaySetup | null = setupQ.data ?? null;
  const imapHost = setup?.imap.host ?? "imap.tungjp.store";
  const smtpHost = setup?.smtp.host ?? "smtp.tungjp.store";
  const address = created?.address || chosen?.address || "";
  const idx = STEPS.indexOf(step);

  async function createPassword() {
    if (!chosenId || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.createGatewayPassword({ aliasId: chosenId, label: t(`gx.app.${app}`) });
      setCreated({ id: res.password.id, secret: res.secret, address: res.password.aliasAddress ?? chosen?.address ?? "" });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const stepLabels: Record<StepId, string> = {
    address: t("gx.step.address"),
    password: t("gx.step.password"),
    app: t("gx.step.app"),
    test: t("gx.step.test"),
    import: t("gx.step.import"),
  };

  const canNext =
    (step === "address" && Boolean(chosenId)) ||
    (step === "password" && Boolean(created)) ||
    step === "app" ||
    step === "test";

  return (
    <div className="page stack g-16">
      <SectionCard
        title={t("gx.title")}
        description={
          <>
            {t("gx.lede")}{" "}
            <Link to="/gmail-exit" className="gx-link">
              {t("gx.whyLink")}
            </Link>
          </>
        }
      >
        <ol className="gx-stepper" aria-label={t("gx.stepsLabel")}>
          {STEPS.map((s, i) => (
            <li key={s} className={i < idx ? "is-done" : i === idx ? "is-current" : ""} aria-current={i === idx ? "step" : undefined}>
              <button
                type="button"
                onClick={() => setStep(s)}
                disabled={s === "test" && !created}
              >
                <span className="gx-stepper-n" aria-hidden="true">
                  {i < idx ? "✓" : i + 1}
                </span>
                <span className="gx-stepper-label">{stepLabels[s]}</span>
              </button>
            </li>
          ))}
        </ol>

        {setupQ.error ? <ErrorBanner message={setupQ.error} /> : null}
        {setup && !setup.enabled ? <div className="banner">{t("mapp.notEnabled")}</div> : null}

        <div className="gx-panel">
          {step === "address" ? (
            <div className="stack g-12">
              <p className="gx-help">{t("gx.address.help")}</p>
              {aliasesQ.loading && !aliasesQ.data ? <Loading /> : null}
              {aliases.length === 0 && !aliasesQ.loading ? (
                <p className="gx-help">
                  {t("gx.address.none")}{" "}
                  <Link to="/settings/addresses?new=1" className="gx-link">
                    {t("gx.address.create")}
                  </Link>
                </p>
              ) : null}
              {aliases.length > 0 ? (
                <div className="gx-choices" role="radiogroup" aria-label={t("gx.step.address")}>
                  {aliases.slice(0, 12).map((a) => (
                    <label key={a.id} className={`gx-choice${a.id === chosenId ? " is-on" : ""}`}>
                      <input
                        type="radio"
                        name="gx-alias"
                        value={a.id}
                        checked={a.id === chosenId}
                        onChange={() => {
                          setAliasId(a.id);
                          setCreated(null);
                        }}
                      />
                      <span className="mono">{a.address}</span>
                    </label>
                  ))}
                </div>
              ) : null}
              <div className="gx-field">
                <span className="gx-val-k">{t("gx.address.appQ")}</span>
                <div className="seg" role="group" aria-label={t("gx.address.appQ")}>
                  {APPS.map((id) => (
                    <button key={id} type="button" className={app === id ? "active" : ""} aria-pressed={app === id} onClick={() => setApp(id)}>
                      {t(`gx.app.${id}`)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : null}

          {step === "password" ? (
            <div className="stack g-12">
              <p className="gx-help">{t("gx.password.help", { address: chosen?.address ?? "" })}</p>
              {created ? (
                <div className="mapp-secret-box" role="status">
                  <div className="mapp-secret-head">{t("mapp.secretTitle", { device: t(`gx.app.${app}`) })}</div>
                  <div className="mapp-secret mono" data-testid="gx-secret">
                    {created.secret}
                  </div>
                  <p className="faint t-xs m-0">{t("mapp.secretOnce")}</p>
                  <div className="row wrap">
                    <CopyButton text={created.secret.replace(/\s+/g, "")} label={t("mapp.copy")} />
                  </div>
                </div>
              ) : (
                <button type="button" className="primary" onClick={() => void createPassword()} disabled={busy || !chosenId}>
                  {busy ? t("mapp.creating") : t("gx.password.create")}
                </button>
              )}
              {error ? <ErrorBanner message={error} /> : null}
            </div>
          ) : null}

          {step === "app" ? (
            <AppSteps
              app={app}
              setApp={setApp}
              address={address}
              secret={created?.secret ?? ""}
              imapHost={imapHost}
              smtpHost={smtpHost}
              setup={setup}
            />
          ) : null}

          {step === "test" && created ? <ConnectionTest passwordId={created.id} app={app} /> : null}

          {step === "import" ? <ImportPanel aliasId={chosenId} aliases={aliases.map((a) => ({ id: a.id, address: a.address }))} /> : null}
        </div>

        <div className="gx-nav">
          <button type="button" className="ghost small" disabled={idx === 0} onClick={() => setStep(STEPS[Math.max(0, idx - 1)]!)}>
            {t("gx.back")}
          </button>
          {idx < STEPS.length - 1 ? (
            <button type="button" className="primary small" disabled={!canNext} onClick={() => setStep(STEPS[idx + 1]!)}>
              {step === "test" ? t("gx.toImport") : t("gx.next")}
            </button>
          ) : (
            <Link to="/inbox" className="btn ghost small">
              {t("gx.finish")}
            </Link>
          )}
        </div>
      </SectionCard>
    </div>
  );
}

function AppSteps({
  app,
  setApp,
  address,
  secret,
  imapHost,
  smtpHost,
  setup,
}: {
  app: AppId;
  setApp: (a: AppId) => void;
  address: string;
  secret: string;
  imapHost: string;
  smtpHost: string;
  setup: GatewaySetup | null;
}) {
  const steps = useMemo(() => {
    const n = (k: string) => t(`gx.${app}.s${k}`, { imap: imapHost, smtp: smtpHost, address });
    const count = { "gmailApp": 5, "gmailWeb": 5, outlook: 4, apple: 3 }[app];
    return Array.from({ length: count }, (_, i) => n(String(i + 1)));
  }, [app, imapHost, smtpHost, address]);
  const showImap = app !== "gmailWeb";
  return (
    <div className="stack g-12">
      <div className="seg" role="group" aria-label={t("gx.address.appQ")}>
        {APPS.map((id) => (
          <button key={id} type="button" className={app === id ? "active" : ""} aria-pressed={app === id} onClick={() => setApp(id)}>
            {t(`gx.app.${id}`)}
          </button>
        ))}
      </div>
      <div className="gx-app-grid">
        <ol className="gx-howto">
          {steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
        <div className="gx-vals" aria-label={t("gx.values")}>
          <ValueRow label={t("gx.v.email")} value={address} />
          <ValueRow label={t("mapp.username")} value={address} />
          {secret ? <ValueRow label={t("mapp.password")} value={secret} secret /> : null}
          {showImap ? (
            <>
              <ValueRow label={t("gx.v.imapHost")} value={imapHost} />
              <ValueRow label={t("gx.v.imapPort")} value="993 · SSL/TLS" />
            </>
          ) : null}
          <ValueRow label={t("gx.v.smtpHost")} value={smtpHost} />
          <ValueRow label={t("gx.v.smtpPort")} value="465 · SSL/TLS" />
          {app === "apple" && setup && secret ? (
            <button
              type="button"
              className="primary small"
              onClick={() =>
                download(
                  `mailvault-${address.replace(/[^a-z0-9@.-]/gi, "_")}.mobileconfig`,
                  buildMobileconfig(setup, address, secret, t("gx.app.apple")),
                  "application/x-apple-aspen-config",
                )
              }
            >
              {t("mapp.mobileconfig")}
            </button>
          ) : null}
          {app === "gmailWeb" ? (
            <a className="btn ghost small" href={GOOGLE_LINKS.sendAs} target="_blank" rel="noopener noreferrer">
              {t("gx.gmailWeb.open")}
            </a>
          ) : null}
        </div>
      </div>
      {app === "gmailWeb" ? <p className="gx-help">{t("gx.gmailWeb.note")}</p> : null}
    </div>
  );
}

function ConnectionTest({ passwordId, app }: { passwordId: string; app: AppId }) {
  const [activity, setActivity] = useState<GatewayActivity | null>(null);
  const [health, setHealth] = useState<GatewayHealth | null>(null);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(Date.now());
  const needImap = app !== "gmailWeb";
  const done = Boolean(activity && (needImap ? activity.imap.ok : activity.smtp.ok));

  useEffect(() => {
    let live = true;
    void api.gatewayHealth().then((h) => live && setHealth(h)).catch(() => live && setHealth(null));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const res = await api.gatewayActivity(passwordId);
        if (!live) return;
        setActivity(res.activity);
        setError(null);
        const ok = needImap ? res.activity.imap.ok && res.activity.smtp.ok : res.activity.smtp.ok;
        // Keep listening for the second protocol for a while; stop after 15 minutes.
        if (!ok && Date.now() - started.current < 15 * 60_000) timer = setTimeout(() => void poll(), 3000);
      } catch (e) {
        if (!live) return;
        setError(errorText(e));
        timer = setTimeout(() => void poll(), 6000);
      }
    };
    void poll();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [passwordId, needImap]);

  const proto = (p: "imap" | "smtp") => {
    const a = activity?.[p];
    return (
      <li className={a?.ok ? "is-ok" : ""} data-testid={`gx-test-${p}`}>
        <span className="gx-tick" aria-hidden="true">
          {a?.ok ? "✓" : ""}
        </span>
        <span>
          <strong>{p === "imap" ? t("gx.test.imap") : t("gx.test.smtp")}</strong>
          <small>{a?.ok ? t("gx.test.okAt", { at: relativeTime(a.at ?? "") }) : t("gx.test.waiting")}</small>
        </span>
      </li>
    );
  };

  return (
    <div className="stack g-12" aria-live="polite">
      <div className={`gx-health${health?.online ? " is-ok" : health ? " is-bad" : ""}`}>
        <span className="gx-dot" aria-hidden="true" />
        {health === null ? t("gx.test.checking") : health.online ? t("gx.test.online") : t("gx.test.offline")}
      </div>
      <p className="gx-help">{done ? t("gx.test.done") : t("gx.test.help")}</p>
      <ul className="gx-test">
        {needImap ? proto("imap") : null}
        {proto("smtp")}
      </ul>
      {activity?.lastFailure ? (
        <div className="gx-fail" role="alert">
          {t(failureKey(activity.lastFailure.outcome))}{" "}
          <span className="faint">
            ({activity.lastFailure.proto.toUpperCase()} · {relativeTime(activity.lastFailure.at)})
          </span>
        </div>
      ) : null}
      {error ? <ErrorBanner message={error} /> : null}
    </div>
  );
}
