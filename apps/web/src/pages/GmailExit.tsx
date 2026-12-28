import { useEffect, useMemo, useState } from "react";
import { SAAS_PLAN_CATALOG } from "@mailvault/shared/constants";
import { copyText } from "../lib/clipboard";
import { lang } from "../lib/i18n";
import { Link, useRoute } from "../lib/router";
import { PublicFooter, PublicNav } from "../components/PublicNav";
import { EXIT_COPY, EXIT_LANGS, fill, pickExitLang, type ExitLang } from "./gmail-exit/copy";
import { comparePrice, usd } from "./gmail-exit/helpers";

/**
 * Public landing page: "Rời Gmail trong 2 phút" (VI / EN / JA).
 *
 * Gmail stops fetching outside mail over POP (and drops Gmailify on the web) in January 2027
 * but keeps "Send mail as". This page explains the move, shows the four steps and the server
 * values, sells the importer, and makes the per-account price point against per-seat
 * Workspace. The real work happens in Settings › Rời Gmail (GmailExitWizard).
 */

const IMAP_HOST = "imap.tungjp.store";
const SMTP_HOST = "smtp.tungjp.store";

function CopyValue({ value, label, copiedLabel }: { value: string; label: string; copiedLabel: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1400);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <button
      type="button"
      className="gx-copy"
      onClick={() => void copyText(value).then((ok) => setDone(ok))}
      aria-label={`${label}: ${value}`}
    >
      {done ? copiedLabel : label}
    </button>
  );
}

export function GmailExit({ authenticated = false }: { authenticated?: boolean }) {
  const { query } = useRoute();
  const [lng, setLng] = useState<ExitLang>(() => pickExitLang(query.get("lang"), lang()));
  const c = EXIT_COPY[lng];
  const [people, setPeople] = useState(3);
  const price = useMemo(() => comparePrice(people), [people]);
  const free = SAAS_PLAN_CATALOG.FREE;
  const pro = SAAS_PLAN_CATALOG.PRO;

  useEffect(() => {
    const prev = document.title;
    document.title = c.metaTitle;
    document.documentElement.setAttribute("lang", lng);
    return () => {
      document.title = prev;
      document.documentElement.setAttribute("lang", lang());
    };
  }, [c.metaTitle, lng]);

  const startTo = authenticated ? "/settings/move" : "/register?next=%2Fsettings%2Fmove";

  return (
    <div className="mkt-shell">
      <PublicNav authenticated={authenticated} />
      <main>
        <section className="gx-hero" aria-labelledby="gx-title">
          <div className="gx-wrap">
            <div className="gx-langs" role="group" aria-label="Language">
              {EXIT_LANGS.map((l) => (
                <button
                  key={l}
                  type="button"
                  className={l === lng ? "is-on" : ""}
                  aria-pressed={l === lng}
                  onClick={() => setLng(l)}
                >
                  {l.toUpperCase()}
                </button>
              ))}
            </div>
            <p className="gx-eyebrow">
              <span className="gx-dot" aria-hidden="true" />
              {c.eyebrow}
            </p>
            <h1 id="gx-title">{c.title}</h1>
            <p className="gx-lede">{c.lede}</p>
            <div className="gx-cta-row">
              <Link to={startTo} className="btn primary">
                {authenticated ? c.ctaStartAuthed : c.ctaStart}
              </Link>
              <a href="#gx-steps" className="btn ghost">
                {c.ctaHow}
              </a>
            </div>
            <p className="gx-note">{c.heroNote}</p>
          </div>
        </section>

        <section className="gx-section" aria-labelledby="gx-change">
          <div className="gx-wrap">
            <h2 id="gx-change" className="gx-h2">
              {c.changeTitle}
            </h2>
            <div className="gx-three">
              <article className="gx-cell">
                <h3>{c.stops}</h3>
                <p>{c.stopsBody}</p>
              </article>
              <article className="gx-cell">
                <h3>{c.keeps}</h3>
                <p>{c.keepsBody}</p>
              </article>
              <article className="gx-cell is-accent">
                <h3>{c.gives}</h3>
                <p>{c.givesBody}</p>
              </article>
            </div>
          </div>
        </section>

        <section className="gx-section" id="gx-steps" aria-labelledby="gx-steps-title">
          <div className="gx-wrap">
            <h2 id="gx-steps-title" className="gx-h2">
              {c.stepsTitle}
            </h2>
            <p className="gx-sub">{c.stepsLede}</p>
            <ol className="gx-steps">
              {c.steps.map((s, i) => (
                <li key={s.title}>
                  <span className="gx-step-n" aria-hidden="true">
                    {i + 1}
                  </span>
                  <div>
                    <h3>{s.title}</h3>
                    <p>{s.body}</p>
                  </div>
                  <span className="gx-step-t">{s.time}</span>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="gx-section" aria-labelledby="gx-apps">
          <div className="gx-wrap gx-split">
            <div>
              <h2 id="gx-apps" className="gx-h2">
                {c.appsTitle}
              </h2>
              <p className="gx-sub">{c.appsLede}</p>
              <ul className="gx-list">
                {c.apps.map((a) => (
                  <li key={a.name}>
                    <strong>{a.name}</strong>
                    <span>{a.body}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="gx-servers" aria-labelledby="gx-servers">
              <h3 id="gx-servers">{c.serversTitle}</h3>
              <p className="gx-sub">{c.serversLede}</p>
              <dl className="gx-kv">
                <dt>{c.incoming}</dt>
                <dd>
                  <span className="mono">{IMAP_HOST}</span>
                  <span className="gx-port">993 · SSL/TLS</span>
                  <CopyValue value={IMAP_HOST} label={c.copy} copiedLabel={c.copied} />
                </dd>
                <dt>{c.outgoing}</dt>
                <dd>
                  <span className="mono">{SMTP_HOST}</span>
                  <span className="gx-port">465 · SSL/TLS</span>
                  <CopyValue value={SMTP_HOST} label={c.copy} copiedLabel={c.copied} />
                </dd>
                <dt>{c.username}</dt>
                <dd>{c.usernameValue}</dd>
                <dt>{c.password}</dt>
                <dd>{c.passwordValue}</dd>
              </dl>
            </div>
          </div>
        </section>

        <section className="gx-section" aria-labelledby="gx-import">
          <div className="gx-wrap gx-split">
            <div>
              <h2 id="gx-import" className="gx-h2">
                {c.importTitle}
              </h2>
              <p className="gx-sub">{c.importBody}</p>
            </div>
            <ul className="gx-checks">
              {c.importPoints.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </div>
        </section>

        <section className="gx-section" aria-labelledby="gx-price">
          <div className="gx-wrap">
            <h2 id="gx-price" className="gx-h2">
              {c.priceTitle}
            </h2>
            <p className="gx-sub">{c.priceLede}</p>
            <div className="gx-price">
              <label className="gx-people" htmlFor="gx-people">
                <span>{c.pricePeople}</span>
                <output htmlFor="gx-people">{price.people}</output>
              </label>
              <input
                id="gx-people"
                type="range"
                min={1}
                max={10}
                step={1}
                value={people}
                onChange={(e) => setPeople(Number(e.target.value))}
              />
              <div className="gx-price-rows">
                <div className="gx-price-row">
                  <div>
                    <strong>{c.priceWorkspace}</strong>
                    <small>
                      {c.priceWorkspaceNote} · {usd(7)} × {price.people}
                    </small>
                  </div>
                  <span className="gx-amount">
                    {usd(price.workspaceUsd)}
                    <small>{c.pricePerMonth}</small>
                  </span>
                </div>
                <div className={`gx-price-row${price.bestPlan === "FREE" ? " is-best" : ""}`}>
                  <div>
                    <strong>{c.priceFree}</strong>
                    <small>{fill(c.priceFreeNote, { domains: free.domainsLimit, aliases: free.aliasesLimit })}</small>
                  </div>
                  <span className="gx-amount">
                    {usd(free.priceUsdMonthly)}
                    <small>{c.pricePerMonth}</small>
                  </span>
                </div>
                <div className={`gx-price-row${price.bestPlan === "PRO" ? " is-best" : ""}`}>
                  <div>
                    <strong>{c.priceUs}</strong>
                    <small>{fill(c.priceUsNote, { domains: pro.domainsLimit, aliases: pro.aliasesLimit })}</small>
                  </div>
                  <span className="gx-amount">
                    {usd(pro.priceUsdMonthly)}
                    <small>{c.pricePerMonth}</small>
                  </span>
                </div>
              </div>
              <div className="gx-price-foot">
                {price.savingUsd > 0 ? (
                  <span className="gx-save" data-testid="gx-save">
                    {fill(c.priceSave, { amount: usd(price.savingUsd) })}
                  </span>
                ) : (
                  <span />
                )}
                <Link to="/pricing" className="gx-link">
                  {c.priceSeePlans} →
                </Link>
              </div>
            </div>
          </div>
        </section>

        <section className="gx-section" aria-labelledby="gx-faq">
          <div className="gx-wrap">
            <h2 id="gx-faq" className="gx-h2">
              {c.faqTitle}
            </h2>
            <div className="gx-faq">
              {c.faq.map((f) => (
                <details key={f.q}>
                  <summary>{f.q}</summary>
                  <p>{f.a}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        <section className="gx-section gx-bottom" aria-labelledby="gx-bottom">
          <div className="gx-wrap gx-bottom-inner">
            <div>
              <h2 id="gx-bottom" className="gx-h2">
                {c.bottomTitle}
              </h2>
              <p className="gx-sub">{c.bottomBody}</p>
            </div>
            <Link to={startTo} className="btn primary">
              {authenticated ? c.ctaStartAuthed : c.ctaStart}
            </Link>
          </div>
          <div className="gx-wrap">
            <p className="gx-source">
              {c.source}{" "}
              <a href="https://support.google.com/mail/answer/17101213" rel="noopener noreferrer" target="_blank">
                support.google.com
              </a>{" "}
              ·{" "}
              <a href="https://workspace.google.com/pricing" rel="noopener noreferrer" target="_blank">
                workspace.google.com/pricing
              </a>
            </p>
          </div>
        </section>
      </main>
      <PublicFooter />
    </div>
  );
}
