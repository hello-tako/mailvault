import { Suspense, lazy, useEffect, useRef } from "react";
import type { SaasSessionView } from "@mailvault/shared";
import { t } from "../lib/i18n";
import { Link, useRoute } from "../lib/router";
import { AiEngineCard } from "../components/AiEngineCard";
import { IconAlias, IconCloud, IconCreditCard, IconGauge, IconGlobe, IconShieldCheck, IconSliders, IconSparkles, IconUsers } from "../components/Icons";
import { ErrorBanner, Loading } from "../components/ui";
import { ConsoleOverview } from "./console/ConsoleOverview";
import { ConsoleByoc } from "./console/ConsoleByoc";
import { ConsoleBilling } from "./console/ConsoleBilling";
import { ConsoleTeam } from "./console/ConsoleTeam";
import { ConsoleSecurity } from "./console/ConsoleSecurity";

const Domains = lazy(() => import("./Domains").then((m) => ({ default: m.Domains })));
const Aliases = lazy(() => import("./Aliases").then((m) => ({ default: m.Aliases })));
const Contacts = lazy(() => import("./Contacts").then((m) => ({ default: m.Contacts })));

export type ConsoleSection =
  | "overview"
  | "byoc"
  | "billing"
  | "team"
  | "ai"
  | "security"
  | "domains"
  | "aliases"
  | "contacts";

/**
 * Dedicated Google Workspace Admin Console (`/console/*`).
 * Clean left navigation on desktop, single-row pill tabs on mobile, 1 sub-page = 1 job.
 */
export function Console({
  section,
  session,
  onSessionRefresh,
}: {
  section: ConsoleSection;
  session: SaasSessionView | null;
  onSessionRefresh?: () => void;
}) {
  const { query } = useRoute();
  const navRef = useRef<HTMLElement>(null);
  const controlPlaneOnly = Boolean(session?.controlPlaneOnly);
  const isOperator = Boolean((session?.isOperator ?? true) && !controlPlaneOnly);

  useEffect(() => {
    const activeEl = navRef.current?.querySelector<HTMLElement>(".rail-link.active");
    activeEl?.scrollIntoView?.({ behavior: "smooth", block: "nearest", inline: "center" });
  }, [section]);

  const navItems: Array<{ id: ConsoleSection; to: string; label: string; Icon: typeof IconCloud }> = [
    { id: "overview", to: "/console", label: t("console.navOverview"), Icon: IconGauge },
    { id: "byoc", to: "/console/byoc", label: t("console.navByoc"), Icon: IconCloud },
    { id: "billing", to: "/console/billing", label: t("console.navBilling"), Icon: IconCreditCard },
    { id: "team", to: "/console/team", label: t("console.navTeam"), Icon: IconUsers },
    { id: "ai", to: "/console/ai", label: t("console.navAi"), Icon: IconSparkles },
    { id: "security", to: "/console/security", label: t("console.navSecurity"), Icon: IconShieldCheck },
    ...(!controlPlaneOnly
      ? [
          { id: "domains" as const, to: "/console/domains", label: t("nav.domains"), Icon: IconGlobe },
          { id: "aliases" as const, to: "/console/aliases", label: t("nav.aliases"), Icon: IconAlias },
          { id: "contacts" as const, to: "/console/contacts", label: t("nav.contacts"), Icon: IconUsers },
        ]
      : []),
  ];

  return (
    <div className="console-layout">
      <nav className="console-nav" ref={navRef} aria-label={t("console.title")}>
        <div className="console-nav-inner">
          <span className="console-nav-chip">{t("console.title")}</span>
          {navItems.map(({ id, to, label, Icon }) => (
            <Link key={id} to={to} className={`rail-link${section === id ? " active" : ""}`}>
              <Icon size={15} />
              <span className="rail-link-label">{label}</span>
            </Link>
          ))}
          <Link to="/settings" className="rail-link">
            <IconSliders size={15} />
            <span className="rail-link-label">{t("nav.settings")}</span>
          </Link>
        </div>
      </nav>

      <div className="console-content">
        <Suspense fallback={<Loading />}>
          {section === "overview" ? (
            <ConsoleOverview session={session} controlPlaneOnly={controlPlaneOnly} />
          ) : section === "byoc" ? (
            <ConsoleByoc session={session} isOperator={isOperator} onSessionRefresh={onSessionRefresh} />
          ) : section === "billing" ? (
            <ConsoleBilling session={session} onSessionRefresh={onSessionRefresh} />
          ) : section === "team" ? (
            <ConsoleTeam session={session} />
          ) : section === "ai" ? (
            <div className="page">
              <div className="page-head">
                <div>
                  <h1>{t("console.navAi")}</h1>
                  <p>{t("console.tileAiDesc")}</p>
                </div>
              </div>
              <AiEngineCard session={session} />
            </div>
          ) : section === "security" ? (
            <ConsoleSecurity
              session={session}
              controlPlaneOnly={controlPlaneOnly}
              onSessionRefresh={onSessionRefresh}
            />
          ) : controlPlaneOnly ? (
            <div className="page stack g-16">
              <ErrorBanner message={t("console.accessRestricted")} />
              <ConsoleOverview session={session} controlPlaneOnly={controlPlaneOnly} />
            </div>
          ) : section === "domains" ? (
            <Domains />
          ) : section === "aliases" ? (
            <Aliases openNew={query.get("new") === "1"} />
          ) : (
            <Contacts />
          )}
        </Suspense>
      </div>
    </div>
  );
}
