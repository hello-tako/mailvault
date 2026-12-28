import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import type { SaasSessionView } from "@mailvault/shared";
import { MQ_MOBILE } from "../../lib/breakpoints";
import { t } from "../../lib/i18n";
import { Link, navigate, useRoute } from "../../lib/router";
import { useMediaQuery } from "../../lib/useMediaQuery";
import { AiEngineCard } from "../../components/AiEngineCard";
import { EcosystemSuiteCard } from "../../components/EcosystemSuiteCard";
import { RulesCard } from "../../components/RulesCard";
import { ScreenerSettingsCard } from "../../components/ScreenerSettingsCard";
import {
  IconAlias,
  IconArrowLeft,
  IconBell,
  IconChevronRight,
  IconCloud,
  IconCompose,
  IconCreditCard,
  IconGauge,
  IconGlobe,
  IconHeartPulse,
  IconKey,
  IconLock,
  IconMailCheck,
  IconSearch,
  IconSparkles,
  IconSun,
  IconUser,
  IconUsers,
  IconFilter,
} from "../../components/Icons";
import { Loading, PageHeader, PageHeaderOverride } from "../../components/ui";
import { AppearanceSettings, NotificationSettings } from "../Settings";
import { ConsoleBilling } from "../console/ConsoleBilling";
import { ConsoleByoc } from "../console/ConsoleByoc";
import { ConsoleOverview } from "../console/ConsoleOverview";
import { ConsoleSecurity } from "../console/ConsoleSecurity";
import { MailAppsCard } from "../console/MailAppsCard";
import { ConsoleTeam } from "../console/ConsoleTeam";
import { ComposeSettings } from "./ComposeSettings";
import { AgentInboxSettings } from "./AgentInboxSettings";
import {
  SETTINGS_SECTIONS,
  filterSettingsPages,
  settingsHref,
  type SettingsPageDef,
  type SettingsPageId,
} from "./registry";

const Domains = lazy(() => import("../Domains").then((m) => ({ default: m.Domains })));
const Aliases = lazy(() => import("../Aliases").then((m) => ({ default: m.Aliases })));
const AliasDetail = lazy(() => import("../AliasDetail").then((m) => ({ default: m.AliasDetail })));
const Contacts = lazy(() => import("../Contacts").then((m) => ({ default: m.Contacts })));
const GmailExitWizard = lazy(() =>
  import("../gmail-exit/GmailExitWizard").then((m) => ({ default: m.GmailExitWizard })),
);

const PAGE_ICON: Record<SettingsPageId, (p: { size?: number }) => React.ReactElement> = {
  account: IconUser,
  appearance: IconSun,
  notifications: IconBell,
  compose: IconCompose,
  addresses: IconAlias,
  move: IconMailCheck,
  domains: IconGlobe,
  rules: IconFilter,
  contacts: IconUsers,
  ai: IconSparkles,
  protocols: IconLock,
  agents: IconKey,
  overview: IconGauge,
  members: IconUsers,
  billing: IconCreditCard,
  infra: IconCloud,
  ops: IconHeartPulse,
};

/**
 * Settings — one place for everything that is not mail: the personal preferences that
 * used to be "Settings" and every page of the old Admin Console, grouped by what they are
 * about rather than who built them. A section nav with search on the left, the page on the
 * right; on a phone the nav is its own screen and a page opens over it with a way back.
 */
export function SettingsScreen({
  page,
  sub,
  pages,
  session,
  onSessionRefresh,
}: {
  page: SettingsPageId | null;
  sub: string | null;
  pages: SettingsPageDef[];
  session: SaasSessionView | null;
  onSessionRefresh?: () => void;
}) {
  const isPhone = useMediaQuery(MQ_MOBILE);
  const [filter, setFilter] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  // `/settings` is the nav itself on a phone; on a wider screen it opens on Appearance.
  const current: SettingsPageId | null = page ?? (isPhone ? null : "appearance");
  const def = pages.find((p) => p.id === current) ?? null;
  const shown = useMemo(() => filterSettingsPages(pages, filter), [pages, filter]);

  // ⌘, opens Settings; pressed again while here, it puts the cursor in the settings search.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        window.setTimeout(() => searchRef.current?.focus(), 0);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const nav = (
    <nav className="stg-nav" aria-label={t("stg.nav")}>
      <h1 className="stg-nav-title">{t("stg.title")}</h1>
      <form
        className="stg-search"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          const first = shown[0];
          if (first) {
            setFilter("");
            navigate(settingsHref(first.id));
          }
        }}
      >
        <IconSearch size={14} />
        <input
          ref={searchRef}
          type="search"
          aria-label={t("stg.search")}
          placeholder={t("stg.search")}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        {!isPhone ? <kbd aria-hidden="true">⌘,</kbd> : null}
      </form>
      {shown.length === 0 ? <p className="stg-nav-empty">{t("stg.noMatch", { q: filter.trim() })}</p> : null}
      {SETTINGS_SECTIONS.map((sec) => {
        const items = shown.filter((p) => p.section === sec.id);
        if (items.length === 0) return null;
        return (
          <div key={sec.id} className="stg-nav-group">
            <div className="stg-nav-label">{t(sec.label)}</div>
            {items.map((p) => {
              const Icon = PAGE_ICON[p.id];
              const active = p.id === current;
              return (
                <Link
                  key={p.id}
                  to={settingsHref(p.id)}
                  aria-current={active ? "page" : undefined}
                  className={`stg-nav-item${active ? " is-active" : ""}`}
                  onClick={() => setFilter("")}
                >
                  <Icon size={16} />
                  <span>{t(p.label)}</span>
                  {isPhone ? <IconChevronRight size={15} /> : null}
                </Link>
              );
            })}
          </div>
        );
      })}
    </nav>
  );

  if (isPhone && !def) {
    return <div className="stg">{nav}</div>;
  }

  const sectionLabel = def ? t(SETTINGS_SECTIONS.find((s) => s.id === def.section)?.label ?? "") : "";
  const header = def
    ? {
        eyebrow: isPhone ? (
          <Link to="/settings" className="stg-back">
            <IconArrowLeft size={14} />
            <span>{t("stg.title")}</span>
          </Link>
        ) : (
          <span className="stg-crumb">
            <Link to="/settings">{t("stg.title")}</Link> › {sectionLabel}
          </span>
        ),
        title: t(def.label),
        lede: t(`${def.label}Desc`),
      }
    : null;

  return (
    <div className="stg">
      {!isPhone ? nav : null}
      <div className="stg-main">
        <Suspense fallback={<Loading />}>
          {def && header ? (
            <PageHeaderOverride.Provider value={sub && def.id === "addresses" ? null : header}>
              {sub && def.id === "addresses" ? (
                <div className="page">
                  {header.eyebrow}
                  <AliasDetail id={sub} />
                </div>
              ) : (
                <SettingsPageBody id={def.id} session={session} onSessionRefresh={onSessionRefresh} />
              )}
            </PageHeaderOverride.Provider>
          ) : (
            <Loading />
          )}
        </Suspense>
      </div>
    </div>
  );
}

function SettingsPageBody({
  id,
  session,
  onSessionRefresh,
}: {
  id: SettingsPageId;
  session: SaasSessionView | null;
  onSessionRefresh?: () => void;
}) {
  const { query } = useRoute();
  const controlPlaneOnly = Boolean(session?.controlPlaneOnly);
  const isOperator = Boolean(session?.isOperator && !controlPlaneOnly);

  switch (id) {
    case "account":
      return (
        <>
          <ConsoleSecurity session={session} controlPlaneOnly={controlPlaneOnly} onSessionRefresh={onSessionRefresh} />
          {!controlPlaneOnly ? (
            <div className="page page--flush stack g-16">
              <MailAppsCard />
            </div>
          ) : null}
        </>
      );
    case "appearance":
      return <AppearanceSettings controlPlaneOnly={controlPlaneOnly} />;
    case "notifications":
      return <NotificationSettings />;
    case "compose":
      return <ComposeSettings />;
    case "addresses":
      return <Aliases openNew={query.get("new") === "1"} />;
    case "move":
      return <GmailExitWizard />;
    case "domains":
      return controlPlaneOnly ? (
        <div className="page stack g-16">
          <PageHeader title={t("stg.domains")} />
          <ConsoleByoc session={session} isOperator={false} onSessionRefresh={onSessionRefresh} part="domains" />
        </div>
      ) : (
        <>
          <Domains />
          <div className="page page--flush stack g-16">
            <EcosystemSuiteCard part="domain" />
            <ConsoleByoc session={session} isOperator={isOperator} onSessionRefresh={onSessionRefresh} part="domains" />
          </div>
        </>
      );
    case "rules":
      return (
        <div className="page stack g-16">
          <PageHeader title={t("stg.rules")} />
          <ScreenerSettingsCard />
          <RulesCard />
        </div>
      );
    case "contacts":
      return <Contacts />;
    case "ai":
      return (
        <div className="page stack g-16">
          <PageHeader title={t("stg.ai")} />
          <AiEngineCard session={session} />
        </div>
      );
    case "protocols":
      return (
        <div className="page stack g-16">
          <PageHeader title={t("stg.protocols")} />
          <EcosystemSuiteCard part="protocols" />
        </div>
      );
    case "agents":
      return <AgentInboxSettings />;
    case "overview":
      return <ConsoleOverview session={session} controlPlaneOnly={controlPlaneOnly} />;
    case "members":
      return <ConsoleTeam session={session} />;
    case "billing":
      return <ConsoleBilling session={session} onSessionRefresh={onSessionRefresh} />;
    case "infra":
      return <ConsoleByoc session={session} isOperator={isOperator} onSessionRefresh={onSessionRefresh} />;
    case "ops":
      return (
        <>
          <ConsoleOverview session={session} controlPlaneOnly={controlPlaneOnly} part="ops" />
          <div className="page page--flush stack g-16">
            <ConsoleByoc session={session} isOperator={isOperator} onSessionRefresh={onSessionRefresh} part="fleet" />
          </div>
        </>
      );
    default:
      return null;
  }
}
