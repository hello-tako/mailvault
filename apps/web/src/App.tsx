import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { Link, matchRoute, navigate, useRoute } from "./lib/router";
import type { ByocMailboxAlias, MessageCounters, SaasSessionView } from "@mailvault/shared";
import { NEW_MAIL_EVENT, connectLive } from "./lib/live";
import { ApiClientError, SESSION_EXPIRED_EVENT, api } from "./lib/api";
import { MQ_DESKTOP, MQ_SPLIT_PANE } from "./lib/breakpoints";
import { copyText } from "./lib/clipboard";
import { t, useLang } from "./lib/i18n";
import { setTheme, theme, useTheme } from "./lib/theme";
import {
  IconAlias,
  IconArchive,
  IconArrowLeft,
  IconClock,
  IconCloud,
  IconCompose,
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
  VaultMark,
} from "./components/Icons";
import { ComposeDockProvider, useComposeDock } from "./lib/composeDock";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { CommandPalette } from "./components/CommandPalette";
import { Loading, Menu, Modal } from "./components/ui";
import { NewMailToast } from "./components/NewMailToast";
import { MailboxRail } from "./components/mail/MailboxRail";
import type { ConsoleSection } from "./pages/Console";
import type { ByocFolder, ByocMailboxCounts } from "./pages/ByocMailbox";

const AuthPortal = lazy(() => import("./pages/AuthPortal").then((m) => ({ default: m.AuthPortal })));
const Landing = lazy(() => import("./pages/Landing").then((m) => ({ default: m.Landing })));
const Pricing = lazy(() => import("./pages/Pricing").then((m) => ({ default: m.Pricing })));
const Inbox = lazy(() => import("./pages/Inbox").then((m) => ({ default: m.Inbox })));
const Onboarding = lazy(() => import("./pages/Onboarding").then((m) => ({ default: m.Onboarding })));
const ByocMailbox = lazy(() => import("./pages/ByocMailbox").then((m) => ({ default: m.ByocMailbox })));
const Console = lazy(() => import("./pages/Console").then((m) => ({ default: m.Console })));
const AliasDetail = lazy(() => import("./pages/AliasDetail").then((m) => ({ default: m.AliasDetail })));
const MessageDetail = lazy(() => import("./pages/MessageDetail").then((m) => ({ default: m.MessageDetail })));
const Settings = lazy(() => import("./pages/Settings").then((m) => ({ default: m.Settings })));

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
    byoc?.connected &&
      byoc.storageMode === "MANAGED" &&
      byoc.workerName &&
      byoc.d1DatabaseId,
  );
}

function GmailWorkspaceShell({
  session,
  onSignedOut,
  onSessionRefresh,
}: {
  session: SaasSessionView | null;
  onSignedOut: () => void;
  onSessionRefresh: () => void | Promise<unknown>;
}) {
  const { path, query } = useRoute();
  const { openCompose } = useComposeDock();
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
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState(false);
  const [counters, setCounters] = useState<MessageCounters | null>(null);
  const [byocCounts, setByocCounts] = useState<ByocMailboxCounts>({
    inbox: 0,
    unread: 0,
    starred: 0,
    sent: 0,
    archived: 0,
    spam: 0,
    trash: 0,
  });
  const [byocAliases, setByocAliases] = useState<ByocMailboxAlias[]>([]);
  const [byocMeta, setByocMeta] = useState<{
    primaryAlias: string | null;
    primaryDomain: string | null;
    nodeUrl: string | null;
  }>({ primaryAlias: null, primaryDomain: null, nodeUrl: null });
  const [addAliasTick, setAddAliasTick] = useState(0);
  const [composeTick, setComposeTick] = useState(0);
  const [copiedByocAlias, setCopiedByocAlias] = useState<string | null>(null);
  const copiedByocAliasTimerRef = useRef<number | null>(null);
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
  const activeDomain = query.get("domain");
  const currentTheme = theme();

  useEffect(() => {
    setDrawerOpen(false);
  }, [path, activeView, activeDomain, byocFolder]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  useEffect(() => {
    setSearchInput(query.get("q") ?? "");
  }, [query]);

  useEffect(() => {
    if (isControlPlaneOnly) return;
    return connectLive().stop;
  }, [isControlPlaneOnly]);

  useEffect(() => {
    if (isControlPlaneOnly) return;
    let stopped = false;
    const refresh = () => {
      void api
        .messageCounters()
        .then((c) => {
          if (stopped) return;
          setCounters(c);
          if ("setAppBadge" in navigator) {
            const unread = c.inbox?.unread ?? 0;
            if (unread > 0) void navigator.setAppBadge(unread).catch(() => undefined);
            else void navigator.clearAppBadge().catch(() => undefined);
          }
        })
        .catch(() => undefined);
    };
    refresh();
    window.addEventListener(NEW_MAIL_EVENT, refresh);
    window.addEventListener("mailvault:counters-changed", refresh);
    return () => {
      stopped = true;
      window.removeEventListener(NEW_MAIL_EVENT, refresh);
      window.removeEventListener("mailvault:counters-changed", refresh);
    };
  }, [isControlPlaneOnly, path, activeView]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        if (isControlPlaneOnly) return;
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
          else if (!isControlPlaneOnly) setPalette(true);
        } else {
          setHelp(true);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isControlPlaneOnly]);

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
        onSessionRefresh();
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
    navigate(buildSearchUrl(searchInput.trim()));
  }

  const mailFolders = [
    {
      id: "all",
      to: "/inbox",
      label: t("nav.inbox"),
      Icon: IconInbox,
      count: counters?.inbox?.unread ?? 0,
      unreadStyle: true,
      active: (path === "/inbox" || path === "/") && !activeDomain && (activeView === "all" || activeView === "unread"),
    },
    {
      id: "starred",
      to: "/inbox?view=starred",
      label: t("inbox.starredTab"),
      Icon: IconStar,
      count: counters?.starred?.total ?? 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "starred",
    },
    {
      id: "snoozed",
      to: "/inbox?view=snoozed",
      label: t("inbox.snoozedTab"),
      Icon: IconClock,
      count: counters?.snoozed?.total ?? 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "snoozed",
    },
    {
      id: "sent",
      to: "/inbox?view=sent",
      label: t("inbox.sentTab"),
      Icon: IconSent,
      count: 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "sent",
    },
    {
      id: "archived",
      to: "/inbox?view=archived",
      label: t("inbox.filed"),
      Icon: IconArchive,
      count: counters?.filed?.total ?? 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "archived",
    },
    {
      id: "spam",
      to: "/inbox?view=spam",
      label: t("inbox.spamTab"),
      Icon: IconShieldAlert,
      count: counters?.spam?.total ?? 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "spam",
    },
    {
      id: "trash",
      to: "/inbox?view=trash",
      label: t("inbox.trashTab"),
      Icon: IconTrash,
      count: counters?.trash?.total ?? 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "trash",
    },
  ];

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

  useEffect(() => {
    return () => {
      if (copiedByocAliasTimerRef.current !== null) {
        window.clearTimeout(copiedByocAliasTimerRef.current);
      }
    };
  }, []);

  async function handleCopyByocAlias(address: string) {
    const ok = await copyText(address);
    if (!ok) return;
    setCopiedByocAlias(address);
    if (copiedByocAliasTimerRef.current !== null) {
      window.clearTimeout(copiedByocAliasTimerRef.current);
    }
    copiedByocAliasTimerRef.current = window.setTimeout(() => {
      copiedByocAliasTimerRef.current = null;
      setCopiedByocAlias((cur) => (cur === address ? null : cur));
    }, 1500);
  }

  const byocMailFolders = [
    {
      id: "inbox",
      to: "/inbox",
      label: t("byocmail.navInbox"),
      Icon: IconInbox,
      count: byocCounts.unread,
      unreadStyle: byocCounts.unread > 0,
      active: byocFolder === "inbox",
    },
    {
      id: "unread",
      to: "/inbox?folder=unread",
      label: t("byocmail.navUnread"),
      Icon: IconInbox,
      count: byocCounts.unread,
      unreadStyle: true,
      active: byocFolder === "unread",
    },
    {
      id: "starred",
      to: "/inbox?folder=starred",
      label: t("byocmail.navStarred"),
      Icon: IconStar,
      count: byocCounts.starred,
      unreadStyle: false,
      active: byocFolder === "starred",
    },
    {
      id: "sent",
      to: "/inbox?folder=sent",
      label: t("inbox.sentTab"),
      Icon: IconSent,
      count: byocCounts.sent,
      unreadStyle: false,
      active: byocFolder === "sent",
    },
    {
      id: "archived",
      to: "/inbox?folder=archived",
      label: t("byocmail.navArchived"),
      Icon: IconArchive,
      count: byocCounts.archived,
      unreadStyle: false,
      active: byocFolder === "archived",
    },
    {
      id: "spam",
      to: "/inbox?folder=spam",
      label: t("inbox.spamTab"),
      Icon: IconShieldAlert,
      count: byocCounts.spam,
      unreadStyle: false,
      active: byocFolder === "spam",
    },
    {
      id: "trash",
      to: "/inbox?folder=trash",
      label: t("byocmail.navTrash"),
      Icon: IconTrash,
      count: byocCounts.trash,
      unreadStyle: false,
      active: byocFolder === "trash",
    },
  ];

  const renderMainContent = () => {
    if (isOnboarding) return <Onboarding onComplete={onSessionRefresh} />;
    if (isSettings) return <Settings />;
    if (consoleSection) {
      return (
        <Console
          section={consoleSection}
          session={session}
          onSessionRefresh={onSessionRefresh}
        />
      );
    }

    if (isControlPlaneOnly) {
      if (path === "/inbox" || byocReady) {
        return (
          <ByocMailbox
            session={session}
            folder={byocFolder}
            searchQuery={query.get("q") ?? ""}
            onCountsChange={setByocCounts}
            onAliasesChange={setByocAliases}
            onMetaChange={setByocMeta}
            triggerAddAliasSignal={addAliasTick}
            triggerComposeSignal={composeTick}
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
        aliasId={query.get("alias") ?? undefined}
        domainId={query.get("domain") ?? undefined}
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

  return (
    <div className={`gmail-shell${railCollapsed && inMailSurface ? " is-rail-collapsed" : ""}`}>
      {/* Unified 64px Google Workspace / Gmail Top Bar */}
      <header className="gmail-topbar">
        <div className="gmail-topbar-left">
          {inMailSurface ? (
            <button
              type="button"
              className="icon-btn"
              aria-label={t("nav.toggleRail")}
              aria-expanded={drawerOpen || !railCollapsed}
              onClick={toggleNavigation}
            >
              <IconMenu size={20} />
            </button>
          ) : null}
          <Link to={isControlPlaneOnly && !byocReady ? "/onboarding" : "/inbox"} className="gmail-brand">
            <VaultMark size={28} />
            <span>MailVault</span>
          </Link>
        </div>

        {/* Center M3 Pill Search Bar in Mailbox; clean section context in Console */}
        {inMailSurface ? (
          <form className="gmail-topbar-center" onSubmit={handleSearchSubmit}>
            <div className="search-pill">
              <IconSearch size={18} style={{ color: "var(--faint)", flexShrink: 0 }} />
              <input
                ref={searchInputRef}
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
              {!isByocMailSurface ? (
                <button
                  type="button"
                  className="kbd-hint hide-mobile"
                  aria-label={t("pal.title")}
                  onClick={() => setPalette(true)}
                >
                  ⌘K
                </button>
              ) : null}
            </div>
          </form>
        ) : (
          <div className="gmail-topbar-center gmail-topbar-tabs row" style={{ gap: 8 }}>
            {!isControlPlaneOnly ? (
              <Link to="/inbox" className="btn ghost small">
                <IconArrowLeft size={15} />
                <span>{t("console.backToMail")}</span>
              </Link>
            ) : (
              <>
                <Link to="/inbox" className={`btn small ${path === "/inbox" ? "tonal" : "ghost"}`}>
                  {t("byocmail.mailboxTab")}
                </Link>
                <Link to="/onboarding" className={`btn small ${isOnboarding ? "tonal" : "ghost"}`}>
                  {t("console.launch60s")}
                </Link>
                <Link to="/console/byoc" className={`btn small ${consoleSection ? "tonal" : "ghost"}`}>
                  {t("console.title")}
                </Link>
              </>
            )}
          </div>
        )}

        <div className="gmail-topbar-right">
          {!inMailSurface ? (
            <Link to="/settings" className="icon-btn hide-mobile" aria-label={t("nav.settings")}>
              <IconSliders size={18} />
            </Link>
          ) : null}
          <button
            type="button"
            className="icon-btn"
            aria-label={t("set.themeLabel")}
            onClick={() => setTheme(currentTheme === "paper" ? "graphite" : "paper")}
          >
            {currentTheme === "paper" ? <IconMoon size={18} /> : <IconSun size={18} />}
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
          <aside className={`gmail-rail${drawerOpen ? " is-open" : ""}`} aria-label={t("nav.mailGroup")}>
            {isByocMailSurface ? (
              <>
                {session?.byoc?.hasStoredToken && session.byoc.storageMode !== "EPHEMERAL" ? (
                  <button
                    type="button"
                    className="gmail-compose-fab"
                    onClick={() => {
                      setDrawerOpen(false);
                      setComposeTick((n) => n + 1);
                    }}
                  >
                    <IconCompose size={18} />
                    <span>{t("inbox.compose")}</span>
                  </button>
                ) : null}

                <nav className="rail-nav">
                  {byocMailFolders.map(({ id, to, label, Icon, count, unreadStyle, active }) => (
                    <Link key={id} to={to} className={`rail-link${active ? " active" : ""}`}>
                      <Icon size={18} />
                      <span className="rail-link-label">{label}</span>
                      {count > 0 ? (
                        <span className={`rail-count${unreadStyle ? " is-unread" : ""}`}>{count}</span>
                      ) : null}
                    </Link>
                  ))}
                </nav>

                <div className="rail-divider" role="separator" />
                <div className="row spread" style={{ padding: "2px 12px" }}>
                  <span className="rail-heading" style={{ padding: 0 }}>
                    {t("byocmail.aliasesHeading")}
                  </span>
                  <button
                    type="button"
                    className="ghost small"
                    style={{ padding: "0 10px", fontSize: 12 }}
                    onClick={() => {
                      setDrawerOpen(false);
                      setAddAliasTick((n) => n + 1);
                    }}
                  >
                    + {t("byocmail.addAliasBtn")}
                  </button>
                </div>
                <div className="stack" style={{ gap: 2, padding: "2px 4px" }}>
                  {byocAliases.length > 0 ? (
                    byocAliases.map((al) => {
                      const paused = al.status === "PAUSED";
                      const copied = copiedByocAlias === al.address;
                      return (
                        <button
                          type="button"
                          key={al.address}
                          className="rail-link ghost"
                          style={{
                            fontSize: 12.5,
                            justifyContent: "flex-start",
                            opacity: paused ? 0.6 : undefined,
                          }}
                          title={t("common.copyX", { what: al.address })}
                          onClick={() => void handleCopyByocAlias(al.address)}
                        >
                          <IconAlias size={14} />
                          <span className="rail-link-label">{al.address}</span>
                          {copied ? (
                            <span className="pill ok" style={{ fontSize: 10.5, padding: "1px 7px" }}>
                              {t("common.copied")}
                            </span>
                          ) : paused ? (
                            <span className="pill neutral" style={{ fontSize: 10.5, padding: "1px 7px" }}>
                              {t("rule.paused")}
                            </span>
                          ) : null}
                        </button>
                      );
                    })
                  ) : byocMeta.primaryAlias ? (
                    <button
                      type="button"
                      className="rail-link ghost"
                      style={{ fontSize: 12.5, justifyContent: "flex-start" }}
                      title={t("common.copyX", { what: byocMeta.primaryAlias })}
                      onClick={() => void handleCopyByocAlias(byocMeta.primaryAlias!)}
                    >
                      <IconAlias size={14} />
                      <span className="rail-link-label">{byocMeta.primaryAlias}</span>
                      {copiedByocAlias === byocMeta.primaryAlias ? (
                        <span className="pill ok" style={{ fontSize: 10.5, padding: "1px 7px" }}>
                          {t("common.copied")}
                        </span>
                      ) : null}
                    </button>
                  ) : null}
                </div>

                <div className="gmail-rail-footer">
                  {byocMeta.nodeUrl ? (
                    <a
                      href={byocMeta.nodeUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="rail-link"
                    >
                      <IconCloud size={17} />
                      <span className="rail-link-label">{t("onboard.openStandaloneNode")} ↗</span>
                    </a>
                  ) : null}
                  <Link to="/console/byoc" className="rail-link">
                    <IconCloud size={17} />
                    <span className="rail-link-label">{t("console.title")}</span>
                    <span className="pill accent">{session?.workspace?.plan ?? "FREE"}</span>
                  </Link>
                  <Link to="/settings" className="rail-link">
                    <IconSliders size={17} />
                    <span className="rail-link-label">{t("nav.settings")}</span>
                  </Link>
                </div>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="gmail-compose-fab"
                  onClick={() => {
                    setDrawerOpen(false);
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
                  }}
                >
                  <IconCompose size={18} />
                  <span>{t("inbox.compose")}</span>
                </button>

                <nav className="rail-nav">
                  {mailFolders.map(({ id, to, label, Icon, count, unreadStyle, active }) => (
                    <Link key={id} to={to} className={`rail-link${active ? " active" : ""}`}>
                      <Icon size={18} />
                      <span className="rail-link-label">{label}</span>
                      {count > 0 ? (
                        <span className={`rail-count${unreadStyle ? " is-unread" : ""}`}>{count}</span>
                      ) : null}
                    </Link>
                  ))}
                </nav>

                <div className="rail-divider" role="separator" />
                <MailboxRail current={activeDomain ?? undefined} counters={counters} />

                <div className="gmail-rail-footer">
                  <Link to="/console" className="rail-link">
                    <IconCloud size={17} />
                    <span className="rail-link-label">{t("console.title")}</span>
                    <span className="pill accent">
                      {session?.isOperator ? "OPERATOR" : (session?.workspace?.plan ?? "FREE")}
                    </span>
                  </Link>
                  <Link to="/settings" className="rail-link">
                    <IconSliders size={17} />
                    <span className="rail-link-label">{t("nav.settings")}</span>
                  </Link>
                </div>
              </>
            )}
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

      {/* Thumb-friendly sticky Mobile Bottom Navigation Bar (< 1024px) */}
      <nav className="mobile-bottom-nav" aria-label={t("nav.mobileNav")}>
        <Link to="/inbox" className={`mobile-bottom-link${inMailSurface ? " active" : ""}`}>
          <IconInbox size={20} />
          <span>{t("nav.mailShort")}</span>
        </Link>
        {isControlPlaneOnly && !byocReady ? (
          <Link to="/onboarding" className={`mobile-bottom-link${isOnboarding ? " active" : ""}`}>
            <IconSparkles size={20} />
            <span>{t("nav.setupShort")}</span>
          </Link>
        ) : null}
        <Link
          to={isControlPlaneOnly ? "/console/byoc" : "/console"}
          className={`mobile-bottom-link${consoleSection ? " active" : ""}`}
        >
          <IconCloud size={20} />
          <span>{t("nav.consoleShort")}</span>
        </Link>
        <Link to="/settings" className={`mobile-bottom-link${isSettings ? " active" : ""}`}>
          <IconSliders size={20} />
          <span>{t("nav.settings")}</span>
        </Link>
      </nav>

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

      {palette ? <CommandPalette onClose={() => setPalette(false)} /> : null}
      {!isControlPlaneOnly ? <NewMailToast /> : null}
    </div>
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
        if (typeof window !== "undefined" && (window.location.search || window.location.pathname !== "/")) {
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

  const shell = (
    <GmailWorkspaceShell
      session={session}
      onSignedOut={handleSignedOut}
      onSessionRefresh={inspectSession}
    />
  );

  // Only mount ComposeDockProvider (which fetches owner /api/outbox/capabilities) for Data Plane owners.
  if (session?.controlPlaneOnly) {
    return shell;
  }

  return <ComposeDockProvider>{shell}</ComposeDockProvider>;
}
