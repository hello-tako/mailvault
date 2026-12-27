import type { SaasSessionView } from "@mailvault/shared";
import { t } from "../../lib/i18n";
import type { NormalizedMailboxItem } from "../../lib/mail-adapter";
import { Link } from "../../lib/router";
import {
  IconAlias,
  IconCloud,
  IconCompose,
  IconGlobe,
  IconSliders,
  IconSparkles,
  IconUsers,
  VaultMark,
} from "../Icons";
import { MailboxRail, WorkspaceSwitcher } from "../mail/MailboxRail";
import { Avatar, Menu, type MenuItem } from "../ui";

export interface RailFolder {
  id: string;
  to: string;
  label: string;
  Icon: (p: { size?: number }) => React.ReactElement;
  folderTone: string;
  count: number;
  unreadStyle: boolean;
  active: boolean;
}

/**
 * The left rail of the mail workspace: brand, the lemon Compose button, the workspace
 * switcher, folders with mono counts, mailboxes (domains + aliases with identity dots),
 * the secondary destinations, and the account row. On phones it is the slide-in drawer.
 */
export function WorkspaceRail({
  open,
  homeHref,
  session,
  collapsed,
  isByoc,
  isControlPlaneOnly,
  byocReady,
  canCompose,
  folders,
  mailboxes,
  totalUnread,
  activeDomain,
  activeAlias,
  searchString,
  nodeUrl,
  planLabel,
  accountMenuItems,
  onCompose,
  onHelp,
  onNavigate,
  onSwitchWorkspace,
}: {
  open: boolean;
  homeHref: string;
  session: SaasSessionView | null;
  collapsed: boolean;
  isByoc: boolean;
  isControlPlaneOnly: boolean;
  byocReady: boolean;
  canCompose: boolean;
  folders: RailFolder[];
  mailboxes: NormalizedMailboxItem[];
  totalUnread: number;
  activeDomain?: string;
  activeAlias?: string;
  searchString: string;
  nodeUrl: string | null;
  planLabel: string;
  accountMenuItems: MenuItem[];
  onCompose: () => void;
  onHelp: () => void;
  onNavigate: (href: string) => void;
  onSwitchWorkspace: (workspaceId: string) => Promise<void>;
}) {
  return (
    <aside className={`gmail-rail${open ? " is-open" : ""}`} aria-label={t("nav.mailGroup")}>
      <div className="rail-head-bar">
        <Link to={homeHref} className="rail-brand" title="MailVault">
          <VaultMark size={34} className="brand-mark" />
          <span className="rail-brand-text">MailVault</span>
        </Link>
      </div>

      {canCompose ? (
        <button
          type="button"
          className="gmail-compose-fab"
          title={t("inbox.compose")}
          aria-label={t("inbox.compose")}
          aria-keyshortcuts="c"
          onClick={onCompose}
        >
          <IconCompose size={17} />
          <span className="gmail-compose-label">{t("inbox.compose")}</span>
          <kbd className="gmail-compose-kbd" aria-hidden="true">
            C
          </kbd>
        </button>
      ) : null}

      <WorkspaceSwitcher
        session={session}
        collapsed={collapsed}
        isByoc={isByoc}
        onSwitchWorkspace={onSwitchWorkspace}
        onNavigate={onNavigate}
      />

      <nav className="rail-nav" aria-label={t("nav.mailGroup")}>
        {folders.map(({ id, to, label, Icon, folderTone, count, unreadStyle, active }) => (
          <Link
            key={id}
            to={to}
            title={label}
            data-folder={folderTone}
            aria-current={active ? "page" : undefined}
            className={`rail-link${active ? " active" : ""}`}
          >
            <span className="rail-icon-wrap">
              <Icon size={17} />
              {unreadStyle && count > 0 ? <span className="rail-unread-dot" aria-hidden="true" /> : null}
            </span>
            <span className="rail-link-label">{label}</span>
            {count > 0 ? (
              <span className={`rail-count${unreadStyle ? " is-unread" : ""}`}>{count}</span>
            ) : null}
          </Link>
        ))}
      </nav>

      <MailboxRail
        mode={isByoc ? "byoc" : "owner"}
        mailboxes={mailboxes}
        totalUnread={totalUnread}
        currentDomainKey={activeDomain}
        currentAliasKey={activeAlias}
        currentSearch={searchString}
        collapsed={collapsed}
        addDomainHref={isByoc ? "/onboarding?step=2&addDomain=1" : "/console/domains"}
        onNavigate={onNavigate}
      />

      <div className="gmail-rail-footer">
        <nav className="rail-util-strip" aria-label={t("console.title")}>
          {nodeUrl ? (
            <a
              href={nodeUrl}
              target="_blank"
              rel="noreferrer"
              className="rail-util-btn"
              title={t("onboard.openStandaloneNode")}
            >
              <IconCloud size={16} />
              <span className="rail-link-label">{t("onboard.openStandaloneNode")} ↗</span>
            </a>
          ) : null}
          <Link to={isByoc ? "/console/byoc" : "/console"} className="rail-util-btn" title={t("console.title")}>
            <IconCloud size={16} />
            <span className="rail-link-label">{t("console.title")}</span>
          </Link>
          {!isControlPlaneOnly ? (
            <>
              <Link to="/console/aliases" className="rail-util-btn" title={t("nav.aliases")}>
                <IconAlias size={16} />
                <span className="rail-link-label">{t("nav.aliases")}</span>
              </Link>
              <Link to="/console/domains" className="rail-util-btn" title={t("nav.domains")}>
                <IconGlobe size={16} />
                <span className="rail-link-label">{t("nav.domains")}</span>
              </Link>
              <Link to="/console/contacts" className="rail-util-btn" title={t("nav.contacts")}>
                <IconUsers size={16} />
                <span className="rail-link-label">{t("nav.contacts")}</span>
              </Link>
            </>
          ) : !byocReady ? (
            <Link to="/onboarding" className="rail-util-btn" title={t("console.launch60s")}>
              <IconSparkles size={16} />
              <span className="rail-link-label">{t("console.launch60s")}</span>
            </Link>
          ) : null}
          <Link to="/settings" className="rail-util-btn" title={t("nav.settings")}>
            <IconSliders size={16} />
            <span className="rail-link-label">{t("nav.settings")}</span>
          </Link>
          <button type="button" className="rail-util-btn" title={t("help.title")} onClick={onHelp}>
            <span className="kbd-glyph" aria-hidden="true">
              ?
            </span>
            <span className="rail-link-label">{t("help.title")}</span>
          </button>
        </nav>

        {session?.user ? (
          <div className="rail-account-row">
            <Menu
              ariaLabel={t("nav.accountMenu")}
              triggerClassName="rail-account-trigger"
              label={
                <span className="rail-account-inner">
                  <Avatar
                    size="sm"
                    name={session.user.displayName || session.user.email}
                    src={session.user.avatarUrl}
                    title={session.user.email}
                  />
                  <span className="rail-account-meta">
                    <span className="rail-account-name">{session.user.displayName || session.user.email}</span>
                    <span className="rail-account-plan">{planLabel}</span>
                  </span>
                </span>
              }
              items={accountMenuItems}
            />
          </div>
        ) : null}
      </div>
    </aside>
  );
}
