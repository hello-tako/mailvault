import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Alias,
  ByocAliasCount,
  ByocMailboxAlias,
  ByocMailboxDomainStat,
  Domain,
  MessageCounters,
  SaasSessionView,
} from "@mailvault/shared";
import { ApiClientError, SESSION_EXPIRED_EVENT, api } from "./lib/api";
import { MQ_DESKTOP, MQ_MOBILE, MQ_SPLIT_PANE } from "./lib/breakpoints";
import { ComposeDockProvider, useComposeDock, type ByocComposeContext } from "./lib/composeDock";
import { t, useLang } from "./lib/i18n";
import { NEW_MAIL_EVENT, connectLive } from "./lib/live";
import {
  BYOC_RAIL_REFRESH_EVENT,
  buildFolderHref,
  normalizeByocMailboxes,
  normalizeOwnerMailboxes,
  notifyByocRailRefresh,
  type NormalizedMailboxItem,
} from "./lib/mail-adapter";
import { Link, matchRoute, navigate, useRoute } from "./lib/router";
import { setTheme, theme, useTheme } from "./lib/theme";
import { useMediaQuery } from "./lib/useMediaQuery";
import {
  IconAlias,
  IconArchive,
  IconArrowLeft,
  IconClock,
  IconCloud,
  IconCompose,
  IconGlobe,
  IconInbox,
  IconMenu,
  IconMoon,
  IconSearch,
  IconSent,
  IconShieldAlert,
  IconSliders,
  IconSparkles,
  IconStar,
  IconSun,
  IconTrash,
  IconUsers,
  VaultMark,
} from "./components/Icons";
import "./styles/mobile-quiet-signal-shell.css";
import { CommandPalette } from "./components/CommandPalette";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { NewMailToast } from "./components/NewMailToast";
import {
  MailboxRail,
  WorkspaceSwitcher,
  switchWorkspaceSession,
} from "./components/mail/MailboxRail";
import { Loading, Menu, Modal } from "./components/ui";
import type { ByocFolder, ByocMailboxCounts, ByocSyncPayload } from "./pages/ByocMailbox";
import type { ConsoleSection } from "./pages/Console";

const AuthPortal = lazy(() =>
  import("./pages/AuthPortal").then((m) => ({ default: m.AuthPortal })),
);
const Landing = lazy(() => import("./pages/Landing").then((m) => ({ default: m.Landing })));
const Pricing = lazy(() => import("./pages/Pricing").then((m) => ({ default: m.Pricing })));
const Inbox = lazy(() => import("./pages/Inbox").then((m) => ({ default: m.Inbox })));
const Onboarding = lazy(() =>
  import("./pages/Onboarding").then((m) => ({ default: m.Onboarding })),
);
const ByocMailbox = lazy(() =>
  import("./pages/ByocMailbox").then((m) => ({ default: m.ByocMailbox })),
);
const Console = lazy(() => import("./pages/Console").then((m) => ({ default: m.Console })));
const AliasDetail = lazy(() =>
  import("./pages/AliasDetail").then((m) => ({ default: m.AliasDetail })),
);
const MessageDetail = lazy(() =>
  import("./pages/MessageDetail").then((m) => ({ default: m.MessageDetail })),
);
const Settings = lazy(() => import("./pages/Settings").then((m) => ({ default: m.Settings })));
const MobileMailCollections = lazy(() =>
  import("./pages/MobileMailCollections").then((m) => ({ default: m.MobileMailCollections })),
);
const MobileQuietSignalCategories = lazy(() =>
  import("./pages/MobileQuietSignalCategories").then((m) => ({ default: m.MobileQuietSignalCategories })),
);

const AUTH_ROUTES = new Set([
  "/login",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/verify-email",
  "/accept-invite",
]);

const SHORTCUTS: Array<[string, string]> = [
  ["⌘K", "help.palette"],
  ["/", "help.search"],
  ["j / k", "help.move"],
  ["e", "help.readNext"],
  ["c", "help.compose"],
  ["r", "help.reply"],
  ["f", "help.forward"],
  ["x", "help.select"],
  ["s", "help.star"],
  ["u", "help.unread"],
  ["?", "help.help"],
];

const EMPTY_BYOC_COUNTS: ByocMailboxCounts = {
  inbox: 0,
  unread: 0,
  starred: 0,
  sent: 0,
  archived: 0,
  spam: 0,
  trash: 0,
};

function resolveConsoleSection(path: string, query: URLSearchParams): ConsoleSection | null {
  if (path === "/console") return "overview";
  if (path === "/console/byoc") return "byoc";
  if (path === "/console/billing" || path === "/billing" || path === "/upgrade") return "billing";
  if (path === "/console/team") return "team";
  if (path === "/console/ai") return "ai";
  if (path === "/console/security") return "security";
  if (path === "/console/domains" || path === "/domains") return "domains";
  if (path === "/console/aliases" || path === "/aliases") return "aliases";
  if (path === "/console/contacts" || path === "/contacts") return "contacts";
  if (path === "/cloud") {
    const tab = query.get("tab");
    if (tab === "pricing") return "billing";
    if (tab === "team") return "team";
    if (tab === "fleet") return "byoc";
    return "byoc";
  }
  return null;
}

function isByocManagedReady(session: SaasSessionView | null | undefined): boolean {
  const byoc = session?.byoc;
  return Boolean(
    byoc?.connected && byoc.storageMode === "MANAGED" && byoc.workerName && byoc.d1DatabaseId,
  );
}

interface SharedMailState {
  ownerCounters: MessageCounters | null;
  ownerMailboxes: NormalizedMailboxItem[];
  byocCounts: ByocMailboxCounts;
  byocAliases: ByocMailboxAlias[];
  byocDomainStats: ByocMailboxDomainStat[];
  byocMailboxes: NormalizedMailboxItem[];
  byocMeta: {
    primaryAlias: string | null;
    primaryDomain: string | null;
    nodeUrl: string | null;
    canSend: boolean;
    domains: string[];
  };
  onByocSyncState: (payload: ByocSyncPayload) => void;
}

function GmailWorkspaceShell({
  session,
  onSignedOut,
  onSessionRefresh,
  shared,
}: {
  session: SaasSessionView | null;
  onSignedOut: () => void;
  onSessionRefresh: () => Promise<unknown>;
  shared: SharedMailState;
}) {
  const { path, query } = useRoute();
  const { openCompose } = useComposeDock();
  const isDesktop = useMediaQuery(MQ_DESKTOP);
  const isPhoneWidth = useMediaQuery(MQ_MOBILE);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(() => {
    try {
      return localStorage.getItem("mailvault-rail-collapsed") === "1";
    } catch {
      return false;
    }
  });
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [searchInput, setSearchInput] = useState(() => query.get("q") ?? "");
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [resendingVerify, setResendingVerify] = useState(false);
  const [verifyBannerMsg, setVerifyBannerMsg] = useState<string | null>(null);

  const isControlPlaneOnly = Boolean(session?.controlPlaneOnly);
  const byocReady = Boolean(session?.byoc?.d1DatabaseId && session?.byoc?.hasStoredToken);
  const consoleSection = resolveConsoleSection(path, query);
  const isOnboarding = path === "/onboarding";
  const isSettings = path === "/settings";
  const isOwnerMailSurface = !isControlPlaneOnly && !consoleSection && !isOnboarding && !isSettings;
  const isByocMailSurface =
    isControlPlaneOnly &&
    !consoleSection &&
    !isOnboarding &&
    !isSettings &&
    (path === "/inbox" || byocReady);
  const inMailSurface = isOwnerMailSurface || isByocMailSurface;

  const searchString = query.toString();
  const activeView = query.get("view") ?? "all";
  const byocFolderParam = query.get("folder") ?? "inbox";
  const byocFolder: ByocFolder =
    byocFolderParam === "unread" ||
    byocFolderParam === "starred" ||
    byocFolderParam === "sent" ||
    byocFolderParam === "archived" ||
    byocFolderParam === "spam" ||
    byocFolderParam === "trash"
      ? byocFolderParam
      : "inbox";
  const activeDomain = query.get("domain") ?? undefined;
  const activeAlias = query.get("alias") ?? undefined;
  const currentTheme = theme();
  const desktopCollapsed = railCollapsed && isDesktop;
  const canShowByocCompose = Boolean(
    session?.byoc?.hasStoredToken && session.byoc.storageMode !== "EPHEMERAL",
  );

  useEffect(() => {
    setDrawerOpen(false);
  }, [path, activeView, activeDomain, activeAlias, byocFolder]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  useEffect(() => {
    if (!mobileSearchOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileSearchOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mobileSearchOpen]);

  useEffect(() => {
    setSearchInput(query.get("q") ?? "");
  }, [query]);

  useEffect(() => {
    if (isControlPlaneOnly) return;
    return connectLive().stop;
  }, [isControlPlaneOnly]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((open) => !open);
        return;
      }
      if ((e.key === "?" || e.key === "/") && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const el = document.activeElement;
        if (
          el instanceof HTMLInputElement ||
          el instanceof HTMLTextAreaElement ||
          el instanceof HTMLSelectElement ||
          (el instanceof HTMLElement && el.isContentEditable)
        ) {
          return;
        }
        e.preventDefault();
        if (e.key === "/") {
          if (searchInputRef.current) searchInputRef.current.focus();
          else setPalette(true);
        } else {
          setHelp(true);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await api.saasLogout();
    } catch {
      /* ignore */
    } finally {
      setSigningOut(false);
      onSignedOut();
    }
  }

  async function handleResendVerification() {
    setResendingVerify(true);
    setVerifyBannerMsg(null);
    try {
      const res = await api.saasResendVerification();
      if (res.alreadyVerified) {
        setVerifyBannerMsg(t("auth.resendVerifyAlready"));
        void onSessionRefresh();
      } else if (res.cooldown) {
        setVerifyBannerMsg(t("auth.resendVerifyCooldown"));
      } else {
        setVerifyBannerMsg(t("auth.resendVerifySent"));
      }
    } catch (err) {
      setVerifyBannerMsg(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setResendingVerify(false);
    }
  }

  const handleSwitchWorkspace = useCallback(
    async (workspaceId: string) => {
      await switchWorkspaceSession(workspaceId);
      await onSessionRefresh();
      setDrawerOpen(false);
      navigate("/inbox");
    },
    [onSessionRefresh],
  );

  const handleRailNavigate = useCallback((href: string) => {
    setDrawerOpen(false);
    navigate(href);
  }, []);

  const handleOpenCompose = useCallback(() => {
    setDrawerOpen(false);
    if (isControlPlaneOnly) {
      openCompose({
        initialFrom: activeAlias || undefined,
        onByocSent: () => {
          notifyByocRailRefresh();
        },
      });
      return;
    }
    openCompose({
      onSent: (outcome) => {
        const wideNow = window.matchMedia(MQ_SPLIT_PANE).matches;
        navigate(
          wideNow
            ? `/inbox?view=sent&open=${encodeURIComponent(outcome.id)}`
            : "/inbox?view=sent",
        );
        window.dispatchEvent(new Event(NEW_MAIL_EVENT));
      },
    });
  }, [activeAlias, isControlPlaneOnly, openCompose]);

  function buildSearchUrl(cleaned: string): string {
    const next = new URLSearchParams();
    for (const key of ["view", "folder", "domain", "alias", "cat", "label"]) {
      const val = query.get(key);
      if (val) next.set(key, val);
    }
    if (cleaned) next.set("q", cleaned);
    const qs = next.toString();
    return qs ? `/inbox?${qs}` : "/inbox";
  }

  function handleSearchSubmit(e: React.FormEvent) {
    e.preventDefault();
    setMobileSearchOpen(false);
    navigate(buildSearchUrl(searchInput.trim()));
  }

  const counters = shared.ownerCounters;
  const byocCounts = shared.byocCounts;

  const ownerMailFolders = [
    {
      id: "all",
      to: buildFolderHref("owner", searchString, "all"),
      label: t("nav.inbox"),
      Icon: IconInbox,
      folderTone: "inbox",
      count: counters?.inbox?.unread ?? 0,
      unreadStyle: true,
      active: (path === "/inbox" || path === "/") && (activeView === "all" || activeView === "unread"),
    },
    {
      id: "starred",
      to: buildFolderHref("owner", searchString, "starred"),
      label: t("inbox.starredTab"),
      Icon: IconStar,
      folderTone: "starred",
      count: counters?.starred?.total ?? 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "starred",
    },
    {
      id: "snoozed",
      to: buildFolderHref("owner", searchString, "snoozed"),
      label: t("inbox.snoozedTab"),
      Icon: IconClock,
      folderTone: "snoozed",
      count: counters?.snoozed?.total ?? 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "snoozed",
    },
    {
      id: "sent",
      to: buildFolderHref("owner", searchString, "sent"),
      label: t("inbox.sentTab"),
      Icon: IconSent,
      folderTone: "sent",
      count: 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "sent",
    },
    {
      id: "archived",
      to: buildFolderHref("owner", searchString, "archived"),
      label: t("inbox.filed"),
      Icon: IconArchive,
      folderTone: "filed",
      count: counters?.filed?.total ?? 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "archived",
    },
    {
      id: "spam",
      to: buildFolderHref("owner", searchString, "spam"),
      label: t("inbox.spamTab"),
      Icon: IconShieldAlert,
      folderTone: "spam",
      count: counters?.spam?.total ?? 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "spam",
    },
    {
      id: "trash",
      to: buildFolderHref("owner", searchString, "trash"),
      label: t("inbox.trashTab"),
      Icon: IconTrash,
      folderTone: "trash",
      count: counters?.trash?.total ?? 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "trash",
    },
  ];

  const byocMailFolders = [
    {
      id: "inbox",
      to: buildFolderHref("byoc", searchString, "inbox"),
      label: t("byocmail.navInbox"),
      Icon: IconInbox,
      folderTone: "inbox",
      count: byocCounts.unread,
      unreadStyle: byocCounts.unread > 0,
      active: byocFolder === "inbox" || byocFolder === "unread",
    },
    {
      id: "starred",
      to: buildFolderHref("byoc", searchString, "starred"),
      label: t("byocmail.navStarred"),
      Icon: IconStar,
      folderTone: "starred",
      count: byocCounts.starred,
      unreadStyle: false,
      active: byocFolder === "starred",
    },
    {
      id: "sent",
      to: buildFolderHref("byoc", searchString, "sent"),
      label: t("inbox.sentTab"),
      Icon: IconSent,
      folderTone: "sent",
      count: byocCounts.sent,
      unreadStyle: false,
      active: byocFolder === "sent",
    },
    {
      id: "archived",
      to: buildFolderHref("byoc", searchString, "archived"),
      label: t("byocmail.navArchived"),
      Icon: IconArchive,
      folderTone: "filed",
      count: byocCounts.archived,
      unreadStyle: false,
      active: byocFolder === "archived",
    },
    {
      id: "spam",
      to: buildFolderHref("byoc", searchString, "spam"),
      label: t("inbox.spamTab"),
      Icon: IconShieldAlert,
      folderTone: "spam",
      count: byocCounts.spam,
      unreadStyle: false,
      active: byocFolder === "spam",
    },
    {
      id: "trash",
      to: buildFolderHref("byoc", searchString, "trash"),
      label: t("byocmail.navTrash"),
      Icon: IconTrash,
      folderTone: "trash",
      count: byocCounts.trash,
      unreadStyle: false,
      active: byocFolder === "trash",
    },
  ];

  const activeFolders = isByocMailSurface ? byocMailFolders : ownerMailFolders;
  const activeMailboxes = isByocMailSurface ? shared.byocMailboxes : shared.ownerMailboxes;
  const activeTotalUnread = isByocMailSurface
    ? byocCounts.unread
    : (counters?.inbox?.unread ?? 0);

  const showVerifyBanner = Boolean(
    session?.authenticated &&
      session.authMode === "saas-session" &&
      session.user?.emailVerified === false,
  );

  const userInitial = (
    session?.user?.displayName?.[0] ??
    session?.user?.email?.[0] ??
    "M"
  ).toUpperCase();

  const renderMainContent = () => {
    if (isOnboarding) return <Onboarding onComplete={onSessionRefresh} />;
    if (isSettings) return <Settings />;
    if (!isControlPlaneOnly && isPhoneWidth && path === "/categories") {
      return <MobileQuietSignalCategories />;
    }
    if (consoleSection) {
      return (
        <Console
          section={consoleSection}
          session={session}
          onSessionRefresh={onSessionRefresh}
        />
      );
    }

    if (!isControlPlaneOnly && isPhoneWidth && (path === "/drafts" || path === "/attachments")) {
      return <MobileMailCollections key={path} kind={path === "/drafts" ? "drafts" : "attachments"} />;
    }

    if (isControlPlaneOnly) {
      if (path === "/inbox" || byocReady) {
        return (
          <ByocMailbox
            session={session}
            folder={byocFolder}
            domainFilter={activeDomain}
            aliasFilter={activeAlias}
            searchQuery={query.get("q") ?? ""}
            mailboxes={shared.byocMailboxes}
            onSyncState={shared.onByocSyncState}
            onSwitchWorkspace={handleSwitchWorkspace}
          />
        );
      }
      return <Onboarding onComplete={onSessionRefresh} />;
    }

    const msgMatch = matchRoute("/messages/:id", path);
    if (msgMatch?.id) return <MessageDetail key={msgMatch.id} id={msgMatch.id} />;
    const aliasMatch = matchRoute("/aliases/:id", path);
    if (aliasMatch?.id) {
      return (
        <div className="console-content">
          <AliasDetail id={aliasMatch.id} />
        </div>
      );
    }

    return (
      <Inbox
        aliasId={activeAlias}
        domainId={activeDomain}
        globalCounters={counters}
        mailboxes={shared.ownerMailboxes}
        session={session}
        onSwitchWorkspace={handleSwitchWorkspace}
      />
    );
  };

  function toggleNavigation() {
    if (typeof window !== "undefined" && window.matchMedia(MQ_DESKTOP).matches) {
      setRailCollapsed((prev) => {
        const next = !prev;
        try {
          localStorage.setItem("mailvault-rail-collapsed", next ? "1" : "0");
        } catch {
          /* ignore */
        }
        return next;
      });
      return;
    }
    setDrawerOpen((v) => !v);
  }

  const accountMenuItems = session?.user
    ? [
        { id: "acct-email", label: session.user.email, onSelect: () => {}, disabled: true },
        {
          id: "acct-console",
          label: t("console.title"),
          onSelect: () => navigate(isControlPlaneOnly ? "/console/byoc" : "/console"),
        },
        {
          id: "acct-settings",
          label: t("nav.settings"),
          onSelect: () => navigate("/settings"),
        },
        ...(session.authMode === "saas-session"
          ? [
              {
                id: "acct-signout",
                label: t("saas.signOut"),
                danger: true,
                disabled: signingOut,
                onSelect: () => void handleSignOut(),
              },
            ]
          : []),
      ]
    : [];

  const activePlanLabel = session?.isOperator
    ? "OPERATOR"
    : (session?.workspace?.effectivePlan ?? session?.workspace?.plan ?? "FREE");

  const contextTitle = isOnboarding
    ? t("console.launch60s")
    : isSettings
      ? t("nav.settings")
      : consoleSection
        ? t("console.title")
        : "MailVault";

  return (
    <div
      className={`gmail-shell${inMailSurface ? " is-mail-surface" : ""}${railCollapsed && inMailSurface ? " is-rail-collapsed" : ""}`}
    >
      {/* Main Stage Column */}
      <div className="studio-stage">
        {isPhoneWidth && !path.startsWith("/messages/") ? (
          <header className="quiet-signal-mobile-appbar">
            <Link to="/inbox" className="quiet-signal-mobile-brand" aria-label="MailVault">
              <VaultMark size={22} />
              <span>MailVault</span>
            </Link>
            <div className="quiet-signal-mobile-actions">
              {session?.user ? (
                <div className="quiet-signal-mobile-avatar-trigger">
                  <Menu
                    ariaLabel={t("nav.accountMenu")}
                    triggerClassName="quiet-signal-mobile-avatar-trigger"
                    label={
                      <span className="avatar sm" title={session.user.email}>
                        {session.user.avatarUrl ? <img src={session.user.avatarUrl} alt="" /> : userInitial}
                      </span>
                    }
                    items={accountMenuItems}
                  />
                </div>
              ) : (
                <span className="quiet-signal-mobile-avatar" aria-hidden="true">{userInitial}</span>
              )}
              <Link
                to="/settings"
                className="quiet-signal-mobile-settings"
                aria-label={t("nav.settings")}
                title={t("nav.settings")}
              >
                <IconSliders size={20} />
              </Link>
            </div>
          </header>
        ) : null}
        <header className={`gmail-topbar${inMailSurface ? " is-mobile-only" : ""}${isPhoneWidth ? " quiet-signal-legacy-topbar" : ""}`}>
          <div className="gmail-topbar-left">
            {inMailSurface ? (
              <button
                type="button"
                className="icon-btn"
                aria-label={t("nav.toggleRail")}
                aria-expanded={drawerOpen || !railCollapsed}
                onClick={toggleNavigation}
              >
                <IconMenu size={19} />
              </button>
            ) : null}
            <Link
              to={isControlPlaneOnly && !byocReady ? "/onboarding" : "/inbox"}
              className="gmail-brand"
            >
              <VaultMark size={24} />
              <span>MailVault</span>
            </Link>
            {!inMailSurface ? <span className="studio-context-title">{contextTitle}</span> : null}
          </div>

          {inMailSurface ? (
            <form className="gmail-topbar-center" onSubmit={handleSearchSubmit}>
              <div className="search-pill">
                <IconSearch size={15} style={{ color: "var(--faint)", flexShrink: 0 }} />
                <input
                  type="search"
                  aria-label={t("inbox.searchPlaceholder")}
                  placeholder={t("inbox.searchPlaceholder")}
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                />
                {searchInput ? (
                  <button
                    type="button"
                    className="search-clear-btn"
                    aria-label={t("common.clearSearch")}
                    onClick={() => {
                      setSearchInput("");
                      navigate(buildSearchUrl(""));
                    }}
                  >
                    ✕
                  </button>
                ) : null}
              </div>
            </form>
          ) : (
            <div className="gmail-topbar-center gmail-topbar-tabs row" style={{ gap: 6 }}>
              {!isControlPlaneOnly ? (
                <Link to="/inbox" className="btn ghost small">
                  <IconArrowLeft size={14} />
                  <span>{t("console.backToMail")}</span>
                </Link>
              ) : (
                <>
                  <Link to="/inbox" className={`btn small ${path === "/inbox" ? "tonal" : "ghost"}`}>
                    {t("byocmail.mailboxTab")}
                  </Link>
                  <Link
                    to="/onboarding"
                    className={`btn small ${isOnboarding ? "tonal" : "ghost"}`}
                  >
                    {t("console.launch60s")}
                  </Link>
                  <Link
                    to="/console/byoc"
                    className={`btn small ${consoleSection ? "tonal" : "ghost"}`}
                  >
                    {t("console.title")}
                  </Link>
                </>
              )}
            </div>
          )}

          <div className="gmail-topbar-right">
            {!inMailSurface ? (
              <button
                type="button"
                className="icon-btn hide-mobile"
                aria-label={t("pal.title")}
                title={t("pal.title")}
                onClick={() => setPalette(true)}
              >
                <IconSearch size={16} />
              </button>
            ) : null}
            <button
              type="button"
              className="icon-btn hide-mobile"
              aria-label={t("help.title")}
              title={t("help.title")}
              onClick={() => setHelp(true)}
            >
              <span style={{ fontFamily: "var(--mono)", fontSize: 13, fontWeight: 700 }}>?</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={t("set.themeLabel")}
              title={t("set.themeLabel")}
              onClick={() => setTheme(currentTheme === "paper" ? "graphite" : "paper")}
            >
              {currentTheme === "paper" ? <IconMoon size={17} /> : <IconSun size={17} />}
            </button>
            {session?.user ? (
              <Menu
                ariaLabel={t("nav.accountMenu")}
                triggerClassName="icon-btn"
                label={
                  <span className="avatar sm" title={session.user.email}>
                    {session.user.avatarUrl ? (
                      <img src={session.user.avatarUrl} alt="" />
                    ) : (
                      userInitial
                    )}
                  </span>
                }
                items={accountMenuItems}
              />
            ) : null}
          </div>
        </header>

        {showVerifyBanner && session?.user ? (
          <div className="verify-strip" role="status">
            <span>
              {verifyBannerMsg ?? t("auth.unverifiedBanner", { email: session.user.email })}
            </span>
            <button
              type="button"
              className="small"
              disabled={resendingVerify}
              onClick={() => void handleResendVerification()}
            >
              {resendingVerify ? t("common.working") : t("auth.resendVerifyBtn")}
            </button>
          </div>
        ) : null}

        {inMailSurface ? (
          <div className="gmail-body">
            <div
              className={`drawer-backdrop${drawerOpen ? " is-open" : ""}`}
              onClick={() => setDrawerOpen(false)}
            />
            <aside
              className={`gmail-rail${drawerOpen ? " is-open" : ""}`}
              aria-label={t("nav.mailGroup")}
            >
              {/* Brand + Collapse + Quick Theme Header (Integrated — ZERO top Gmail bar on desktop!) */}
              <div className="rail-head-bar">
                <Link
                  to={isControlPlaneOnly && !byocReady ? "/onboarding" : "/inbox"}
                  className="rail-brand"
                  title="MailVault"
                >
                  <VaultMark size={24} />
                  <span className="rail-brand-text">MailVault</span>
                </Link>
                <div className="rail-head-actions">
                  <button
                    type="button"
                    className="rail-head-icon"
                    aria-label={t("set.themeLabel")}
                    title={t("set.themeLabel")}
                    onClick={() => setTheme(currentTheme === "paper" ? "graphite" : "paper")}
                  >
                    {currentTheme === "paper" ? <IconMoon size={15} /> : <IconSun size={15} />}
                  </button>
                  <button
                    type="button"
                    className="rail-head-icon"
                    aria-label={t("nav.toggleRail")}
                    title={t("nav.toggleRail")}
                    aria-expanded={drawerOpen || !railCollapsed}
                    onClick={toggleNavigation}
                  >
                    <IconMenu size={16} />
                  </button>
                </div>
              </div>

              <WorkspaceSwitcher
                session={session}
                collapsed={desktopCollapsed}
                isByoc={isByocMailSurface}
                onSwitchWorkspace={handleSwitchWorkspace}
                onNavigate={handleRailNavigate}
              />

              {/* Command Search & Primary Compose Cluster */}
              <div className="rail-command-cluster">
                <form className="rail-search-form" onSubmit={handleSearchSubmit}>
                  <IconSearch size={14} className="rail-search-icon" />
                  <input
                    ref={searchInputRef}
                    type="search"
                    className="rail-search-input"
                    aria-label={t("inbox.searchPlaceholder")}
                    placeholder={t("inbox.searchPlaceholder")}
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                  />
                  {searchInput ? (
                    <button
                      type="button"
                      className="rail-search-clear"
                      aria-label={t("common.clearSearch")}
                      onClick={() => {
                        setSearchInput("");
                        navigate(buildSearchUrl(""));
                      }}
                    >
                      ✕
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="rail-search-kbd"
                      aria-label={t("pal.title")}
                      title={t("pal.title")}
                      onClick={() => setPalette(true)}
                    >
                      ⌘K
                    </button>
                  )}
                </form>

                {desktopCollapsed ? (
                  <button
                    type="button"
                    className="rail-mini-search"
                    title={t("pal.title")}
                    aria-label={t("pal.title")}
                    onClick={() => setPalette(true)}
                  >
                    <IconSearch size={16} />
                  </button>
                ) : null}

                {!isByocMailSurface || canShowByocCompose ? (
                  <button
                    type="button"
                    className="gmail-compose-fab"
                    title={t("inbox.compose")}
                    aria-label={t("inbox.compose")}
                    onClick={handleOpenCompose}
                  >
                    <IconCompose size={15} />
                    <span className="gmail-compose-label">{t("inbox.compose")}</span>
                  </button>
                ) : null}
              </div>

              <nav className="rail-nav">
                {activeFolders.map(({ id, to, label, Icon, folderTone, count, unreadStyle, active }) => (
                  <Link
                    key={id}
                    to={to}
                    title={label}
                    data-folder={folderTone}
                    className={`rail-link${active ? " active" : ""}`}
                  >
                    <span className="rail-icon-wrap">
                      <Icon size={16} />
                      {unreadStyle && count > 0 ? (
                        <span className="rail-unread-dot" aria-hidden="true" />
                      ) : null}
                    </span>
                    <span className="rail-link-label">{label}</span>
                    {count > 0 ? (
                      <span className={`rail-count${unreadStyle ? " is-unread" : ""}`}>{count}</span>
                    ) : null}
                  </Link>
                ))}
              </nav>

              <div className="rail-divider" role="separator" />

              <MailboxRail
                mode={isByocMailSurface ? "byoc" : "owner"}
                mailboxes={activeMailboxes}
                totalUnread={activeTotalUnread}
                currentDomainKey={activeDomain}
                currentAliasKey={activeAlias}
                currentSearch={searchString}
                collapsed={desktopCollapsed}
                addDomainHref={
                  isByocMailSurface ? "/onboarding?step=2&addDomain=1" : "/console/domains"
                }
                onNavigate={handleRailNavigate}
              />

              <div className="gmail-rail-footer">
                {isByocMailSurface && shared.byocMeta.nodeUrl ? (
                  <a
                    href={shared.byocMeta.nodeUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="rail-link"
                    title={t("onboard.openStandaloneNode")}
                  >
                    <IconCloud size={15} />
                    <span className="rail-link-label">{t("onboard.openStandaloneNode")} ↗</span>
                  </a>
                ) : null}

                {/* Compact Workspace Utility Strip (Console, Domains, Aliases, Contacts, Settings, Shortcuts) */}
                <div className="rail-util-strip" role="navigation" aria-label={t("console.title")}>
                  <Link
                    to={isByocMailSurface ? "/console/byoc" : "/console"}
                    className="rail-util-btn"
                    title={t("console.title")}
                    aria-label={t("console.title")}
                  >
                    <IconCloud size={15} />
                  </Link>
                  {!isControlPlaneOnly ? (
                    <>
                      <Link
                        to="/console/domains"
                        className="rail-util-btn"
                        title={t("nav.domains")}
                        aria-label={t("nav.domains")}
                      >
                        <IconGlobe size={15} />
                      </Link>
                      <Link
                        to="/console/aliases"
                        className="rail-util-btn"
                        title={t("nav.aliases")}
                        aria-label={t("nav.aliases")}
                      >
                        <IconAlias size={15} />
                      </Link>
                      <Link
                        to="/console/contacts"
                        className="rail-util-btn"
                        title={t("nav.contacts")}
                        aria-label={t("nav.contacts")}
                      >
                        <IconUsers size={15} />
                      </Link>
                    </>
                  ) : !byocReady ? (
                    <Link
                      to="/onboarding"
                      className="rail-util-btn"
                      title={t("console.launch60s")}
                      aria-label={t("console.launch60s")}
                    >
                      <IconSparkles size={15} />
                    </Link>
                  ) : null}
                  <Link
                    to="/settings"
                    className="rail-util-btn"
                    title={t("nav.settings")}
                    aria-label={t("nav.settings")}
                  >
                    <IconSliders size={15} />
                  </Link>
                  <button
                    type="button"
                    className="rail-util-btn"
                    title={t("help.title")}
                    aria-label={t("help.title")}
                    onClick={() => setHelp(true)}
                  >
                    <span className="mono" style={{ fontSize: 12, fontWeight: 700 }}>?</span>
                  </button>
                </div>

                {session?.user ? (
                  <div className="rail-account-row">
                    <Menu
                      ariaLabel={t("nav.accountMenu")}
                      triggerClassName="rail-account-trigger"
                      label={
                        <span className="rail-account-inner">
                          <span className="avatar sm" title={session.user.email}>
                            {session.user.avatarUrl ? (
                              <img src={session.user.avatarUrl} alt="" />
                            ) : (
                              userInitial
                            )}
                          </span>
                          <span className="rail-account-meta">
                            <span className="rail-account-name">
                              {session.user.displayName || session.user.email}
                            </span>
                            <span className="rail-account-plan">{activePlanLabel}</span>
                          </span>
                        </span>
                      }
                      items={accountMenuItems}
                    />
                  </div>
                ) : null}
              </div>
            </aside>

            <main className="gmail-main">
              <div className="gmail-sheet">
                <ErrorBoundary>
                  <Suspense fallback={<Loading />}>{renderMainContent()}</Suspense>
                </ErrorBoundary>
              </div>
            </main>
          </div>
        ) : (
          <main style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
            <ErrorBoundary>
              <Suspense fallback={<Loading />}>{renderMainContent()}</Suspense>
            </ErrorBoundary>
          </main>
        )}
      </div>

      {/* Thumb-friendly sticky Mobile Bottom Navigation Bar (< 820px) */}
      <nav
        className={`mobile-bottom-nav${path.startsWith("/messages/") ? " is-reader-hidden" : ""}`}
        aria-label={t("nav.mobileNav")}
      >
        <div className="mobile-bottom-links-legacy">
          <Link to="/inbox" className={`mobile-bottom-link${inMailSurface ? " active" : ""}`}>
            <IconInbox size={19} />
            <span>{t("nav.mailShort")}</span>
          </Link>
          {isControlPlaneOnly && !byocReady ? (
            <Link to="/onboarding" className={`mobile-bottom-link${isOnboarding ? " active" : ""}`}>
              <IconSparkles size={19} />
              <span>{t("nav.setupShort")}</span>
            </Link>
          ) : null}
          <Link
            to={isControlPlaneOnly ? "/console/byoc" : "/console"}
            className={`mobile-bottom-link${consoleSection ? " active" : ""}`}
          >
            <IconCloud size={19} />
            <span>{t("nav.consoleShort")}</span>
          </Link>
          <Link to="/settings" className={`mobile-bottom-link${isSettings ? " active" : ""}`}>
            <IconSliders size={19} />
            <span>{t("nav.settings")}</span>
          </Link>
        </div>
        <div className="mobile-bottom-links-quiet">
          <Link
            to="/inbox"
            className={`mobile-bottom-link${inMailSurface && !query.get("q") ? " active" : ""}`}
            aria-current={inMailSurface && !query.get("q") ? "page" : undefined}
          >
            <IconInbox size={20} />
            <span>{t("nav.mailShort")}</span>
          </Link>
          <button
            type="button"
            className={`mobile-bottom-link${mobileSearchOpen || Boolean(query.get("q")) ? " active" : ""}`}
            aria-label={t("common.search")}
            aria-pressed={mobileSearchOpen}
            onClick={() => setMobileSearchOpen(true)}
          >
            <IconSearch size={20} />
            <span>{t("common.search")}</span>
          </button>
          <Link
            to="/console/contacts"
            className={`mobile-bottom-link${consoleSection === "contacts" ? " active" : ""}`}
            aria-current={consoleSection === "contacts" ? "page" : undefined}
          >
            <IconUsers size={20} />
            <span>{t("nav.contacts")}</span>
          </Link>
          <Link
            to="/settings"
            className={`mobile-bottom-link${isSettings ? " active" : ""}`}
            aria-current={isSettings ? "page" : undefined}
          >
            <IconSliders size={20} />
            <span>{t("nav.settings")}</span>
          </Link>
        </div>
      </nav>

      {mobileSearchOpen ? (
        <div className="mobile-search-overlay" role="dialog" aria-modal="true" aria-label={t("common.search")}>
          <button
            type="button"
            className="mobile-search-backdrop"
            aria-label={t("common.close")}
            onClick={() => setMobileSearchOpen(false)}
          />
          <section className="mobile-search-panel">
            <div className="mobile-search-heading">
              <div>
                <span className="mobile-search-kicker">MailVault</span>
                <h2>{t("common.search")}</h2>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label={t("common.close")}
                onClick={() => setMobileSearchOpen(false)}
              >
                ×
              </button>
            </div>
            <form className="mobile-search-form" onSubmit={handleSearchSubmit}>
              <IconSearch size={18} />
              <input
                className="search"
                type="search"
                aria-label={t("inbox.searchPlaceholder")}
                placeholder={t("inbox.searchPlaceholder")}
                value={searchInput}
                autoFocus
                onChange={(e) => setSearchInput(e.target.value)}
              />
              <button type="submit" className="primary" aria-label={t("common.search")}>
                <IconSearch size={17} />
              </button>
            </form>
          </section>
        </div>
      ) : null}

      {help ? (
        <Modal title={t("help.title")} onClose={() => setHelp(false)}>
          <ul className="help-list">
            {SHORTCUTS.map(([keys, label]) => (
              <li key={keys}>
                <kbd>{keys}</kbd>
                <span>{t(label)}</span>
              </li>
            ))}
          </ul>
        </Modal>
      ) : null}

      {palette ? (
        <CommandPalette
          onClose={() => setPalette(false)}
          controlPlaneOnly={isControlPlaneOnly}
          ownerDomains={shared.ownerMailboxes}
          byocDomains={shared.byocDomainStats}
          byocAliases={shared.byocAliases}
          onCompose={!isByocMailSurface || canShowByocCompose ? handleOpenCompose : undefined}
        />
      ) : null}
      {!isControlPlaneOnly ? <NewMailToast /> : null}
    </div>
  );
}

function AuthenticatedWorkspace({
  session,
  onSignedOut,
  onSessionRefresh,
}: {
  session: SaasSessionView;
  onSignedOut: () => void;
  onSessionRefresh: () => Promise<unknown>;
}) {
  const { query } = useRoute();
  const isControlPlaneOnly = Boolean(session.controlPlaneOnly);
  const byocReady = Boolean(session.byoc?.d1DatabaseId && session.byoc?.hasStoredToken);
  const workspaceKey = session.workspace?.id ?? "";
  const activeDomain = query.get("domain") ?? undefined;

  // Owner shared mailbox data
  const [ownerCounters, setOwnerCounters] = useState<MessageCounters | null>(null);
  const [ownerDomains, setOwnerDomains] = useState<Domain[]>([]);
  const [ownerAliases, setOwnerAliases] = useState<Alias[]>([]);

  // BYOC shared mailbox data
  const [byocCounts, setByocCounts] = useState<ByocMailboxCounts>(EMPTY_BYOC_COUNTS);
  const [byocAliases, setByocAliases] = useState<ByocMailboxAlias[]>([]);
  const [byocDomainStats, setByocDomainStats] = useState<ByocMailboxDomainStat[]>([]);
  const [byocAliasCounts, setByocAliasCounts] = useState<ByocAliasCount[]>([]);
  const [byocMeta, setByocMeta] = useState<{
    primaryAlias: string | null;
    primaryDomain: string | null;
    nodeUrl: string | null;
    canSend: boolean;
    domains: string[];
  }>({
    primaryAlias: session.byoc?.primaryAlias ?? null,
    primaryDomain: session.byoc?.primaryDomain ?? null,
    nodeUrl: null,
    canSend: false,
    domains: (session.byoc?.domains ?? []).map((d) => d.name),
  });

  // Owner rail & global counters loader (single source of truth for navigator.setAppBadge)
  useEffect(() => {
    if (isControlPlaneOnly) return;
    let stopped = false;
    const refresh = () => {
      void Promise.all([
        api.messageCounters().catch(() => null),
        api.listDomains().catch(() => null),
        api.listAliases(undefined, "active").catch(() => null),
      ]).then(([c, d, a]) => {
        if (stopped) return;
        if (c) {
          setOwnerCounters(c);
          if ("setAppBadge" in navigator) {
            const unread = c.inbox?.unread ?? 0;
            if (unread > 0) void navigator.setAppBadge(unread).catch(() => undefined);
            else void navigator.clearAppBadge().catch(() => undefined);
          }
        }
        if (d) setOwnerDomains(d.items);
        if (a) setOwnerAliases(a.items);
      });
    };
    refresh();
    window.addEventListener(NEW_MAIL_EVENT, refresh);
    window.addEventListener("mailvault:counters-changed", refresh);
    return () => {
      stopped = true;
      window.removeEventListener(NEW_MAIL_EVENT, refresh);
      window.removeEventListener("mailvault:counters-changed", refresh);
    };
  }, [isControlPlaneOnly, workspaceKey]);

  // BYOC rail & global counters loader
  useEffect(() => {
    if (!isControlPlaneOnly || !byocReady) return;
    let stopped = false;
    const refreshByoc = () => {
      void Promise.all([
        api.byocCounters().catch(() => null),
        api.byocListAliases().catch(() => null),
      ]).then(([cRes, aRes]) => {
        if (stopped) return;
        if (cRes) {
          setByocCounts(cRes.counts);
          setByocDomainStats(cRes.mailboxes);
          setByocAliasCounts(cRes.aliasCounts);
          if ("setAppBadge" in navigator) {
            const unread = cRes.counts.unread ?? 0;
            if (unread > 0) void navigator.setAppBadge(unread).catch(() => undefined);
            else void navigator.clearAppBadge().catch(() => undefined);
          }
        }
        if (aRes) {
          setByocAliases(aRes.items);
          setByocMeta((prev) => ({
            ...prev,
            domains: aRes.domains.length > 0 ? aRes.domains : prev.domains,
          }));
        }
      });
    };
    refreshByoc();
    window.addEventListener(BYOC_RAIL_REFRESH_EVENT, refreshByoc);
    return () => {
      stopped = true;
      window.removeEventListener(BYOC_RAIL_REFRESH_EVENT, refreshByoc);
    };
  }, [byocReady, isControlPlaneOnly, workspaceKey]);

  const onByocSyncState = useCallback((payload: ByocSyncPayload) => {
    if (payload.counts) setByocCounts(payload.counts);
    if (payload.mailboxes) setByocDomainStats(payload.mailboxes);
    if (payload.aliasCounts) setByocAliasCounts(payload.aliasCounts);
    if (payload.aliases) setByocAliases(payload.aliases);
    if (payload.meta) {
      setByocMeta((prev) => ({
        primaryAlias: payload.meta?.primaryAlias ?? prev.primaryAlias,
        primaryDomain: payload.meta?.primaryDomain ?? prev.primaryDomain,
        nodeUrl: payload.meta?.nodeUrl ?? prev.nodeUrl,
        canSend: payload.meta?.canSend ?? prev.canSend,
        domains:
          payload.meta?.domains && payload.meta.domains.length > 0
            ? payload.meta.domains
            : prev.domains,
      }));
    }
  }, []);

  const ownerMailboxes = useMemo(
    () => normalizeOwnerMailboxes(ownerDomains, ownerCounters, ownerAliases, activeDomain),
    [activeDomain, ownerAliases, ownerCounters, ownerDomains],
  );

  const byocMailboxes = useMemo(
    () =>
      normalizeByocMailboxes(
        byocDomainStats,
        byocAliases,
        byocAliasCounts,
        session.byoc?.domains ?? [],
        byocMeta.primaryDomain ?? session.byoc?.primaryDomain,
      ),
    [
      byocAliasCounts,
      byocAliases,
      byocDomainStats,
      byocMeta.primaryDomain,
      session.byoc?.domains,
      session.byoc?.primaryDomain,
    ],
  );

  const byocComposeContext = useMemo<ByocComposeContext>(
    () => ({
      aliases: byocAliases,
      domains:
        byocMeta.domains.length > 0
          ? byocMeta.domains
          : byocMailboxes.map((m) => m.name),
      canSend: byocMeta.canSend || Boolean(session.byoc?.workerName && session.byoc?.hasStoredToken),
      primaryAlias: byocMeta.primaryAlias ?? session.byoc?.primaryAlias ?? null,
      onSent: () => {
        notifyByocRailRefresh();
      },
    }),
    [
      byocAliases,
      byocMailboxes,
      byocMeta.canSend,
      byocMeta.domains,
      byocMeta.primaryAlias,
      session.byoc?.hasStoredToken,
      session.byoc?.primaryAlias,
      session.byoc?.workerName,
    ],
  );

  const shared = useMemo<SharedMailState>(
    () => ({
      ownerCounters,
      ownerMailboxes,
      byocCounts,
      byocAliases,
      byocDomainStats,
      byocMailboxes,
      byocMeta,
      onByocSyncState,
    }),
    [
      byocAliases,
      byocCounts,
      byocDomainStats,
      byocMailboxes,
      byocMeta,
      onByocSyncState,
      ownerCounters,
      ownerMailboxes,
    ],
  );

  return (
    <ComposeDockProvider
      mode={isControlPlaneOnly ? "byoc" : "owner"}
      byocContext={isControlPlaneOnly ? byocComposeContext : undefined}
    >
      <GmailWorkspaceShell
        session={session}
        onSignedOut={onSignedOut}
        onSessionRefresh={onSessionRefresh}
        shared={shared}
      />
    </ComposeDockProvider>
  );
}

export function App() {
  const { path, query } = useRoute();
  useLang();
  useTheme();

  const [sessionChecked, setSessionChecked] = useState(false);
  const [sessionError, setSessionError] = useState(false);
  const [session, setSession] = useState<SaasSessionView | null>(null);

  const inspectSession = useCallback(async (): Promise<SaasSessionView | null> => {
    try {
      const s = await api.saasSession();
      setSession(s);
      setSessionError(false);
      setSessionChecked(true);
      return s;
    } catch {
      setSessionError(true);
      setSessionChecked(true);
      return null;
    }
  }, []);

  useEffect(() => {
    void inspectSession();
    let cooling = false;
    const onExpired = () => {
      if (cooling) return;
      cooling = true;
      setTimeout(() => {
        cooling = false;
      }, 1500);
      void inspectSession();
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, [inspectSession]);

  const isAuthRoute = AUTH_ROUTES.has(path);

  useEffect(() => {
    if (!sessionChecked || !session?.authenticated) return;
    if (path !== "/login" && path !== "/register") return;
    const plan = query.get("plan");
    const next = query.get("next");
    const defaultDest = session.controlPlaneOnly
      ? isByocManagedReady(session)
        ? "/inbox"
        : "/onboarding"
      : "/inbox";
    const dest = plan
      ? `/console/billing?plan=${encodeURIComponent(plan)}`
      : next && next.startsWith("/") && !next.startsWith("//")
        ? next
        : defaultDest;
    navigate(dest, true);
  }, [sessionChecked, session, path, query]);

  const handleAuthenticated = useCallback(
    (targetPath?: string) => {
      void inspectSession().then((fresh) => {
        const isDefaultConsole = Boolean(fresh?.controlPlaneOnly && targetPath === "/console");
        const dest =
          targetPath && !isDefaultConsole
            ? targetPath
            : fresh?.controlPlaneOnly
              ? isByocManagedReady(fresh)
                ? "/inbox"
                : "/onboarding"
              : "/inbox";
        if (
          typeof window !== "undefined" &&
          (window.location.search || window.location.pathname !== "/")
        ) {
          window.history.replaceState({}, "", `/#${dest}`);
          window.dispatchEvent(new HashChangeEvent("hashchange"));
          return;
        }
        navigate(dest, true);
      });
    },
    [inspectSession],
  );

  const handleSignedOut = useCallback(() => {
    try {
      localStorage.removeItem("mailvault-draft");
      localStorage.removeItem("mailvault-last-unread");
      sessionStorage.removeItem("mailvault-plan-intent");
      if (typeof indexedDB !== "undefined") {
        indexedDB.deleteDatabase("mailvault-local-v1");
      }
    } catch {
      /* ignore storage errors */
    }
    setSession((prev) => ({
      authenticated: false,
      authMode: "unauthenticated",
      saasRegistrationOpen: prev?.saasRegistrationOpen ?? true,
      controlPlaneOnly: false,
      isOperator: false,
      googleOAuthEnabled: prev?.googleOAuthEnabled,
      cloudflareOAuthEnabled: prev?.cloudflareOAuthEnabled,
      emailSendingAvailable: prev?.emailSendingAvailable,
      user: null,
      workspace: null,
      byoc: null,
    }));
    navigate("/", true);
    void inspectSession();
  }, [inspectSession]);

  if (!sessionChecked) {
    return (
      <div className="auth-loading" aria-busy="true" aria-label={t("common.loading")}>
        <VaultMark size={40} />
      </div>
    );
  }

  const splash = (
    <div className="auth-loading" aria-busy="true" aria-label={t("common.loading")}>
      <VaultMark size={40} />
    </div>
  );

  // Dedicated public Pricing page accessible both before & after login
  if (path === "/pricing") {
    return (
      <Suspense fallback={splash}>
        <Pricing authenticated={Boolean(session?.authenticated)} />
      </Suspense>
    );
  }

  // Explicit auth routes render pure centered AuthPortal (redirect already-signed-in users off login/register)
  if (isAuthRoute) {
    if (session?.authenticated && (path === "/login" || path === "/register")) {
      return splash;
    }
    return (
      <Suspense fallback={splash}>
        <AuthPortal session={session} onAuthenticated={handleAuthenticated} />
      </Suspense>
    );
  }

  // Fail closed when session introspection fails: never mount authenticated shell with session = null.
  if (sessionError || !session) {
    return (
      <div className="auth-page">
        <main className="auth-box stack" style={{ textAlign: "center", gap: 14 }}>
          <VaultMark size={40} />
          <h1>MailVault</h1>
          <p className="muted" style={{ margin: 0 }}>
            {t("console.sessionError")}
          </p>
          <button
            type="button"
            className="primary block"
            onClick={() => {
              setSessionChecked(false);
              void inspectSession();
            }}
          >
            {t("common.retry")}
          </button>
        </main>
      </div>
    );
  }

  // Unauthenticated visitor routing: strict separation between Landing (`/`) and Auth (`/login`)
  if (!session.authenticated) {
    if (session.saasRegistrationOpen && (path === "/" || path === "")) {
      return (
        <Suspense fallback={splash}>
          <Landing authenticated={false} />
        </Suspense>
      );
    }
    return (
      <Suspense fallback={splash}>
        <AuthPortal session={session} onAuthenticated={handleAuthenticated} />
      </Suspense>
    );
  }

  return (
    <AuthenticatedWorkspace
      session={session}
      onSignedOut={handleSignedOut}
      onSessionRefresh={inspectSession}
    />
  );
}
