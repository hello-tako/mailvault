import type { SaasSessionView } from "@mailvault/shared";
import { t } from "../../lib/i18n";
import { Link } from "../../lib/router";
import {
  IconAlias,
  IconCommand,
  IconCompose,
  IconGear,
  IconReceipt,
  IconUsers,
  VaultMark,
} from "../Icons";
import { Avatar, Menu, type MenuItem } from "../ui";

export interface RailFolder {
  id: string;
  to: string;
  label: string;
  Icon: (p: { size?: number }) => React.ReactElement;
  count: number;
  /** The count is unread mail (shown as a badge) rather than a total (not shown on the rail). */
  unreadStyle: boolean;
  active: boolean;
}

/**
 * The one navigation column of the app — 56px of icons, the same on mail, settings and
 * everything that used to be the Admin Console, so moving between them never swaps the
 * frame. Folders on top; the places you manage (addresses, contacts) below a hairline;
 * the palette, Settings and the account at the foot. On phones it is replaced by the
 * bottom command bar.
 */
export function AppRail({
  homeHref,
  session,
  canCompose,
  folders,
  showManage,
  addressesActive,
  contactsActive,
  ledgerActive = false,
  settingsActive,
  accountMenuItems,
  onCompose,
  onPalette,
}: {
  homeHref: string;
  session: SaasSessionView | null;
  canCompose: boolean;
  folders: RailFolder[];
  showManage: boolean;
  addressesActive: boolean;
  contactsActive: boolean;
  ledgerActive?: boolean;
  settingsActive: boolean;
  accountMenuItems: MenuItem[];
  onCompose: () => void;
  onPalette: () => void;
}) {
  return (
    <nav className="app-rail" aria-label={t("shell.appNav")}>
      <Link to={homeHref} className="app-rail-brand" title="MailVault" aria-label="MailVault">
        <VaultMark size={30} />
      </Link>

      {canCompose ? (
        <button
          type="button"
          className="app-rail-compose"
          title={t("shell.compose")}
          aria-label={t("inbox.compose")}
          aria-keyshortcuts="c"
          onClick={onCompose}
        >
          <IconCompose size={17} />
        </button>
      ) : null}

      <div className="app-rail-group">
        {folders.map(({ id, to, label, Icon, count, unreadStyle, active }) => (
          <Link
            key={id}
            to={to}
            title={label}
            aria-label={unreadStyle && count > 0 ? `${label} (${count})` : label}
            aria-current={active ? "page" : undefined}
            data-folder={id}
            className={`app-rail-btn${active ? " is-active" : ""}`}
          >
            <Icon size={18} />
            {unreadStyle && count > 0 ? (
              <span className="app-rail-badge" aria-hidden="true">
                {count > 99 ? "99+" : count}
              </span>
            ) : null}
          </Link>
        ))}
      </div>

      {showManage ? (
        <>
          <span className="app-rail-sep" aria-hidden="true" />
          <div className="app-rail-group">
            <Link
              to="/settings/addresses"
              title={t("shell.addresses")}
              aria-label={t("shell.addresses")}
              aria-current={addressesActive ? "page" : undefined}
              className={`app-rail-btn${addressesActive ? " is-active" : ""}`}
            >
              <IconAlias size={18} />
            </Link>
            <Link
              to="/settings/contacts"
              title={t("shell.contacts")}
              aria-label={t("shell.contacts")}
              aria-current={contactsActive ? "page" : undefined}
              className={`app-rail-btn${contactsActive ? " is-active" : ""}`}
            >
              <IconUsers size={18} />
            </Link>
            <Link
              to="/ledger"
              title={t("ledger.title")}
              aria-label={t("ledger.title")}
              aria-current={ledgerActive ? "page" : undefined}
              className={`app-rail-btn${ledgerActive ? " is-active" : ""}`}
            >
              <IconReceipt size={18} />
            </Link>
          </div>
        </>
      ) : null}

      <span className="app-rail-spacer" aria-hidden="true" />

      <div className="app-rail-foot">
        <button
          type="button"
          className="app-rail-btn"
          title={t("shell.commands")}
          aria-label={t("pal.title")}
          aria-keyshortcuts="Meta+K Control+K"
          onClick={onPalette}
        >
          <IconCommand size={17} />
        </button>
        <Link
          to="/settings"
          title={t("shell.settings")}
          aria-label={t("nav.settings")}
          aria-current={settingsActive ? "page" : undefined}
          className={`app-rail-btn${settingsActive ? " is-active" : ""}`}
        >
          <IconGear size={18} />
        </Link>
        {session?.user ? (
          <Menu
            ariaLabel={t("nav.accountMenu")}
            triggerClassName="app-rail-account"
            label={
              <Avatar
                size="sm"
                name={session.user.displayName || session.user.email}
                src={session.user.avatarUrl}
                title={session.user.email}
              />
            }
            items={accountMenuItems}
          />
        ) : null}
      </div>
    </nav>
  );
}
