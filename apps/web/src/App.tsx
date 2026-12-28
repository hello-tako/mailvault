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
import { MQ_MOBILE, MQ_SPLIT_PANE } from "./lib/breakpoints";
import { ComposeDockProvider, useComposeDock, type ByocComposeContext } from "./lib/composeDock";
import { t, useLang } from "./lib/i18n";
import { NEW_MAIL_EVENT, connectLive } from "./lib/live";
import {
  BYOC_RAIL_REFRESH_EVENT,
  normalizeByocMailboxes,
  normalizeOwnerMailboxes,
  notifyByocRailRefresh,
  type NormalizedMailboxItem,
} from "./lib/mail-adapter";
import { currentPath, matchRoute, navigate, useRoute } from "./lib/router";
import { AccountMenuContext } from "./components/shell/AccountMenu";
import { GO_PREFIX_MS, SHORTCUT_GROUPS, goShortcutTarget } from "./components/shell/shortcuts";
import { useTheme } from "./lib/theme";
import { useMediaQuery } from "./lib/useMediaQuery";
import { VaultMark } from "./components/Icons";
import { CommandPalette } from "./components/CommandPalette";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { NewMailToast } from "./components/NewMailToast";
import { AppRail } from "./components/shell/AppRail";
import { PhoneMoreSheet, PhoneTabBar, type PhoneTab } from "./components/shell/PhoneTabBar";
import { buildByocFolders, buildOwnerFolders, railFolders } from "./components/shell/folders";
import { Loading, Modal } from "./components/ui";
import type { ByocFolder, ByocMailboxCounts, ByocSyncPayload } from "./pages/ByocMailbox";
import {
  isSettingsPageId,
  legacySettingsTarget,
  settingsContext,
  visibleSettingsPages,
} from "./pages/settings/registry";

const AuthPortal = lazy(() =>
  import("./pages/AuthPortal").then((m) => ({ default: m.AuthPortal })),
);
const Landing = lazy(() => import("./pages/Landing").then((m) => ({ default: m.Landing })));
const Pricing = lazy(() => import("./pages/Pricing").then((m) => ({ default: m.Pricing })));
const TempPolicy = lazy(() => import("./components/temp/TempPolicy").then((m) => ({ default: m.TempPolicy })));
const GmailExit = lazy(() => import("./pages/GmailExit").then((m) => ({ default: m.GmailExit })));
const Inbox = lazy(() => import("./pages/Inbox").then((m) => ({ default: m.Inbox })));
const Onboarding = lazy(() =>
  import("./pages/Onboarding").then((m) => ({ default: m.Onboarding })),
);
const ByocMailbox = lazy(() =>
  import("./pages/ByocMailbox").then((m) => ({ default: m.ByocMailbox })),
);
const MessageDetail = lazy(() =>
  import("./pages/MessageDetail").then((m) => ({ default: m.MessageDetail })),
);
const Ledger = lazy(() => import("./pages/Ledger").then((m) => ({ default: m.Ledger })));
const SettingsScreen = lazy(() =>
  import("./pages/settings/SettingsScreen").then((m) => ({ default: m.SettingsScreen })),
);

const AUTH_ROUTES = new Set([
  "/login",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/verify-email",
  "/accept-invite",
]);


const EMPTY_BYOC_COUNTS: ByocMailboxCounts = {
  inbox: 0,
  unread: 0,
  starred: 0,
  sent: 0,
  archived: 0,
  spam: 0,
  trash: 0,
};

function isByocManagedReady(session: SaasSessionView | null | undefined): boolean {
  const byoc = session?.byoc;
  return Boolean(
    byoc?.connected && byoc.storageMode === "MANAGED" && byoc.workerName && byoc.d1DatabaseId,
  );
}

function isTypingTarget(el: Element | null): boolean {
  return (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement ||
    (el instanceof HTMLElement && el.isContentEditable)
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

/**
 * The one app shell (Layout A, "command-first"): a 56px icon rail and the stage beside it,
 * identical on mail, Settings and everything the Admin Console used to hold. No top bar —
 * search lives in the list it searches, everything else is one ⌘K away. Phones swap the
 * rail for a bottom command bar.
 */
function AppShell({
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
  const { openCompose, windowCount } = useComposeDock();
  const isPhone = useMediaQuery(MQ_MOBILE);
  const wide = useMediaQuery(MQ_SPLIT_PANE);
  const [palette, setPalette] = useState<null | "dialog" | "sheet" | "search">(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [resendingVerify, setResendingVerify] = useState(false);
  const [verifyBannerMsg, setVerifyBannerMsg] = useState<string | null>(null);

  const isControlPlaneOnly = Boolean(session?.controlPlaneOnly);
  const byocReady = Boolean(session?.byoc?.d1DatabaseId && session?.byoc?.hasStoredToken);
  const isOnboarding = path === "/onboarding";
  const isSettings = path === "/settings" || path.startsWith("/settings/");
  const legacyTarget = path === "/settings" ? null : legacySettingsTarget(path, query);
  const msgMatch = matchRoute("/messages/:id", path);
  const isByocMailSurface =
    isControlPlaneOnly && !isSettings && !isOnboarding && !legacyTarget && (path === "/inbox" || byocReady);
  const isLedger = !isControlPlaneOnly && path === "/ledger";
  const isOwnerMailSurface = !isControlPlaneOnly && !isSettings && !isOnboarding && !legacyTarget && !isLedger;

  const settingsSegments = isSettings ? path.split("/").filter(Boolean).slice(1) : [];
  const settingsPage = isSettingsPageId(settingsSegments[0]) ? settingsSegments[0] : null;
  const settingsSub = settingsSegments[1] ?? null;
  const settingsPages = useMemo(() => visibleSettingsPages(settingsContext(session)), [session]);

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
  const canShowByocCompose = Boolean(
    session?.byoc?.hasStoredToken && session.byoc.storageMode !== "EPHEMERAL",
  );
  const canCompose = !isControlPlaneOnly || canShowByocCompose;

  // Old addresses (bookmarks, mailed links, the billing return URL) land on their new page.
  useEffect(() => {
    if (!legacyTarget) return;
    // Redirect only the address that is still in the bar: if the hash has already moved on,
    // replacing it would throw away where the user (or a link) just went.
    if (currentPath() !== path) return;
    const qs = query.toString();
    navigate(qs ? `${legacyTarget}?${qs}` : legacyTarget, true);
  }, [legacyTarget, path, query]);

  // A settings page this account cannot see falls back to the first one it can.
  useEffect(() => {
    if (!isSettings || !settingsSegments[0]) return;
    if (settingsPage && settingsPages.some((p) => p.id === settingsPage)) return;
    const first = settingsPages[0];
    if (first) navigate(`/settings/${first.id}`, true);
  }, [isSettings, settingsPage, settingsPages, settingsSegments[0]]);

  // Hairline "quiet" tokens apply to everything the signed-in app paints, portals included.
  useEffect(() => {
    document.documentElement.dataset.surface = "app";
    return () => {
      delete document.documentElement.dataset.surface;
    };
  }, []);

  useEffect(() => {
    setPalette(null);
    setMoreOpen(false);
  }, [path]);

  useEffect(() => {
    if (isControlPlaneOnly) return;
    return connectLive().stop;
  }, [isControlPlaneOnly]);

  // Go-to shortcuts (g i, g s, g t, g a, g ,). Capture phase, so the second key never also
  // reaches the list's own single-key shortcuts (s would star, a would reply-all).
  const goScope = useRef({ mode: "owner" as "owner" | "byoc", search: "" });
  goScope.current = { mode: isControlPlaneOnly ? "byoc" : "owner", search: searchString };
  useEffect(() => {
    let pendingAt = 0;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) {
        pendingAt = 0;
        return;
      }
      if (isTypingTarget(document.activeElement)) return;
      if (document.querySelector(".palette, .modal, [role='dialog']")) {
        pendingAt = 0;
        return;
      }
      if (pendingAt && Date.now() - pendingAt <= GO_PREFIX_MS) {
        pendingAt = 0;
        const href = goShortcutTarget(e.key, goScope.current.mode, goScope.current.search);
        if (href) {
          e.preventDefault();
          e.stopImmediatePropagation();
          navigate(href);
        }
        return;
      }
      pendingAt = 0;
      if (e.key === "g" && !e.shiftKey) {
        pendingAt = Date.now();
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((open) => (open ? null : "dialog"));
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        navigate("/settings");
        return;
      }
      if ((e.key === "?" || e.key === "/") && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (isTypingTarget(document.activeElement)) return;
        if (document.querySelector(".palette, .modal")) return;
        e.preventDefault();
        if (e.key === "/") {
          const field = document.querySelector<HTMLInputElement>("[data-mail-search]");
          if (field) field.focus();
          else setPalette("dialog");
        } else {
          setHelp(true);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const handleSignOut = useCallback(async () => {
    setSigningOut(true);
    try {
      await api.saasLogout();
    } catch {
      /* ignore */
    } finally {
      setSigningOut(false);
      onSignedOut();
    }
  }, [onSignedOut]);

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
      await api.switchWorkspace(workspaceId);
      await onSessionRefresh();
      navigate("/inbox");
    },
    [onSessionRefresh],
  );

  const handleOpenCompose = useCallback(() => {
    setPalette(null);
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

  const counters = shared.ownerCounters;
  const allFolders = isControlPlaneOnly
    ? buildByocFolders({ byocFolder, searchString, counts: shared.byocCounts })
    : buildOwnerFolders({ path, activeView, searchString, counters });
  // Outside the mailbox no folder is "current", even though the URL may still carry a view.
  const inMail = isOwnerMailSurface || isByocMailSurface;
  const folders = inMail ? allFolders : allFolders.map((f) => ({ ...f, active: false }));

  const showVerifyBanner = Boolean(
    session?.authenticated &&
      session.authMode === "saas-session" &&
      session.user?.emailVerified === false,
  );

  const homeHref = isControlPlaneOnly && !byocReady ? "/onboarding" : "/inbox";

  const accountMenuItems = session?.user
    ? [
        { id: "acct-email", label: session.user.email, onSelect: () => {}, disabled: true },
        { id: "acct-account", label: t("stg.account"), onSelect: () => navigate("/settings/account") },
        { id: "acct-help", label: t("help.title"), onSelect: () => setHelp(true) },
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

  const accountMenu = useMemo(
    () =>
      session?.user
        ? {
            name: session.user.displayName || session.user.email,
            email: session.user.email,
            avatarUrl: session.user.avatarUrl,
            items: accountMenuItems,
          }
        : null,
    // accountMenuItems is rebuilt each render; the user and the sign-out state are what change it.
    [session?.user, signingOut],
  );

  const renderMainContent = () => {
    if (isOnboarding) return <Onboarding onComplete={onSessionRefresh} />;
    if (isSettings) {
      return (
        <SettingsScreen
          page={settingsPage}
          sub={settingsSub}
          pages={settingsPages}
          session={session}
          onSessionRefresh={onSessionRefresh}
        />
      );
    }
    if (legacyTarget) return <Loading />;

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

    if (isLedger) return <Ledger />;

    // A deep link to one message opens it in the reading pane beside its list on a wide
    // screen, and as its own screen on a phone.
    if (msgMatch?.id && !wide) return <MessageDetail key={msgMatch.id} id={msgMatch.id} />;

    return (
      <Inbox
        aliasId={activeAlias}
        domainId={activeDomain}
        globalCounters={counters}
        mailboxes={shared.ownerMailboxes}
        session={session}
        forcedOpenId={msgMatch?.id}
        onSwitchWorkspace={handleSwitchWorkspace}
      />
    );
  };

  // Below the split pane (< 900px) the rail gives way to the bottom tab bar. A message, a
  // BYOC reader or a full-screen composer owns the whole screen (with its own back), so the
  // bar steps aside for them, and for the onboarding wizard.
  const tabbar = !wide;
  const readingNarrow = !wide && (Boolean(msgMatch?.id) || (isControlPlaneOnly && Boolean(query.get("open"))));
  const showTabbar = tabbar && !readingNarrow && !isOnboarding && windowCount === 0;
  const inboxFolder = allFolders[0];
  const settingsOther = isSettings && settingsPage !== "addresses" && settingsPage !== "contacts";
  const addressesTab = isControlPlaneOnly
    ? { to: "/settings/domains", label: t("tabbar.domains") }
    : { to: "/settings/addresses", label: t("tabbar.addresses") };
  const addressesActive = isControlPlaneOnly ? settingsPage === "domains" : settingsPage === "addresses";
  const activeTab: PhoneTab = moreOpen
    ? "more"
    : inMail && inboxFolder?.active
      ? "inbox"
      : addressesActive
        ? "addresses"
        : inMail || isSettings
          ? "more"
          : null;

  return (
    <AccountMenuContext.Provider value={accountMenu}>
    <div
      className={`app-shell${isPhone ? " is-phone" : ""}${inMail ? " is-mail" : ""}${tabbar ? " has-tabbar" : ""}${showTabbar ? " tabbar-on" : ""}`}
    >
      {!tabbar ? (
        <AppRail
          homeHref={homeHref}
          session={session}
          canCompose={canCompose}
          folders={railFolders(folders)}
          showManage={!isControlPlaneOnly}
          addressesActive={settingsPage === "addresses"}
          contactsActive={settingsPage === "contacts"}
          ledgerActive={isLedger}
          settingsActive={isSettings && settingsPage !== "addresses" && settingsPage !== "contacts"}
          accountMenuItems={accountMenuItems}
          onCompose={handleOpenCompose}
          onPalette={() => setPalette("dialog")}
        />
      ) : null}

      <div className="app-stage">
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

        <main className="app-main">
          <ErrorBoundary>
            <Suspense fallback={<Loading />}>{renderMainContent()}</Suspense>
          </ErrorBoundary>
        </main>
      </div>

      {showTabbar ? (
        <PhoneTabBar
          active={activeTab}
          inboxHref={inboxFolder?.to ?? "/inbox"}
          unread={inboxFolder?.count ?? 0}
          canCompose={canCompose}
          addresses={addressesTab}
          onSearch={() => {
            setMoreOpen(false);
            setPalette("search");
          }}
          onCompose={() => {
            setMoreOpen(false);
            handleOpenCompose();
          }}
          onMore={() => {
            setPalette(null);
            setMoreOpen(true);
          }}
        />
      ) : null}

      {moreOpen && tabbar ? (
        <PhoneMoreSheet
          onClose={() => setMoreOpen(false)}
          mode={isControlPlaneOnly ? "byoc" : "owner"}
          folders={folders}
          mailboxes={isControlPlaneOnly ? shared.byocMailboxes : shared.ownerMailboxes}
          currentSearch={searchString}
          currentDomain={activeDomain}
          showContacts={!isControlPlaneOnly}
          contactsActive={settingsPage === "contacts"}
          settingsActive={settingsOther}
          accountEmail={session?.user?.email}
          onSignOut={session?.authMode === "saas-session" ? () => void handleSignOut() : undefined}
        />
      ) : null}

      {help ? (
        <Modal title={t("help.title")} onClose={() => setHelp(false)}>
          <div className="help-groups">
            {SHORTCUT_GROUPS.map((group) => (
              <section key={group.title} aria-label={t(group.title)}>
                <h3 className="help-group-title">{t(group.title)}</h3>
                <ul className="help-list">
                  {group.keys.map(([keys, label]) => (
                    <li key={keys}>
                      <span className="help-keys">
                        {keys.split(" ").map((k, i) =>
                          k === "/" && keys.includes(" / ") ? (
                            <span key={i} className="help-or">/</span>
                          ) : (
                            <kbd key={i}>{k}</kbd>
                          ),
                        )}
                      </span>
                      <span>{t(label)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </Modal>
      ) : null}

      {palette ? (
        <CommandPalette
          variant={palette === "dialog" ? "dialog" : "sheet"}
          focusSearch={palette === "search"}
          onClose={() => setPalette(null)}
          controlPlaneOnly={isControlPlaneOnly}
          ownerDomains={shared.ownerMailboxes}
          byocDomains={shared.byocDomainStats}
          byocAliases={shared.byocAliases}
          folders={allFolders}
          settingsPages={settingsPages}
          onCompose={canCompose ? handleOpenCompose : undefined}
          onHelp={() => setHelp(true)}
          onSignOut={session?.authMode === "saas-session" ? () => void handleSignOut() : undefined}
        />
      ) : null}
      {!isControlPlaneOnly ? <NewMailToast /> : null}
    </div>
    </AccountMenuContext.Provider>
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
      <AppShell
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
      ? `/settings/billing?plan=${encodeURIComponent(plan)}`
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

  // Tempmail responsible-use policy (the temp plane has no site; its /abuse 301s here)
  if (path === "/temp-policy") {
    return (
      <Suspense fallback={splash}>
        <TempPolicy authenticated={Boolean(session?.authenticated)} />
      </Suspense>
    );
  }

  // Public "Rời Gmail trong 2 phút" landing (VI/EN/JA), before and after login.
  if (path === "/gmail-exit") {
    return (
      <Suspense fallback={splash}>
        <GmailExit authenticated={Boolean(session?.authenticated)} />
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
        <main className="auth-box stack text-center g-14">
          <VaultMark size={40} />
          <h1>MailVault</h1>
          <p className="muted m-0">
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
