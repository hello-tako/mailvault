import { t } from "../../lib/i18n";
import { buildMailboxScopeHref, type MailMode, type NormalizedMailboxItem } from "../../lib/mail-adapter";
import { navigate, Link } from "../../lib/router";
import { setTheme, THEME_CHOICES, useTheme, type ThemeChoice } from "../../lib/theme";
import {
  IconAlias,
  IconAuto,
  IconCheck,
  IconCompose,
  IconGear,
  IconGlobe,
  IconInbox,
  IconLogOut,
  IconMoon,
  IconMoreHorizontal,
  IconSearch,
  IconSun,
  IconUser,
  IconUsers,
} from "../Icons";
import { BottomSheet } from "../ui";
import type { RailFolder } from "./AppRail";

export type PhoneTab = "inbox" | "addresses" | "more" | null;

/**
 * Phone / narrow navigation (< 900px): one bottom tab bar in place of the desktop rail.
 * Inbox · Search · Compose · Addresses · More. Hairline top border, one lemon accent for the
 * current tab, the compose key is the only filled control. The list reserves the bar's height
 * at its foot (iOS safe area included), so the bar never sits on a row.
 */
export function PhoneTabBar({
  active,
  inboxHref,
  unread,
  canCompose,
  addresses,
  onSearch,
  onCompose,
  onMore,
}: {
  active: PhoneTab;
  inboxHref: string;
  unread: number;
  canCompose: boolean;
  /** Where the fourth tab goes: the owner's addresses, or a BYOC node's domains. */
  addresses: { to: string; label: string } | null;
  onSearch: () => void;
  onCompose: () => void;
  onMore: () => void;
}) {
  const badge = unread > 99 ? "99+" : String(unread);
  return (
    <nav className="tabbar" aria-label={t("nav.mobileNav")}>
      <Link
        to={inboxHref}
        className={`tabbar-item${active === "inbox" ? " is-active" : ""}`}
        aria-current={active === "inbox" ? "page" : undefined}
        aria-label={unread > 0 ? `${t("tabbar.inbox")} (${unread})` : t("tabbar.inbox")}
        data-tab="inbox"
      >
        <span className="tabbar-icon">
          <IconInbox size={21} />
          {unread > 0 ? (
            <span className="tabbar-badge" aria-hidden="true">
              {badge}
            </span>
          ) : null}
        </span>
        <span className="tabbar-label">{t("tabbar.inbox")}</span>
      </Link>

      <button type="button" className="tabbar-item" data-tab="search" aria-haspopup="dialog" onClick={onSearch}>
        <span className="tabbar-icon">
          <IconSearch size={21} />
        </span>
        <span className="tabbar-label">{t("tabbar.search")}</span>
      </button>

      {canCompose ? (
        <button
          type="button"
          className="tabbar-item tabbar-compose"
          data-tab="compose"
          aria-label={t("inbox.compose")}
          onClick={onCompose}
        >
          <span className="tabbar-compose-key">
            <IconCompose size={20} />
          </span>
          <span className="tabbar-label">{t("tabbar.compose")}</span>
        </button>
      ) : null}

      {addresses ? (
        <Link
          to={addresses.to}
          className={`tabbar-item${active === "addresses" ? " is-active" : ""}`}
          aria-current={active === "addresses" ? "page" : undefined}
          data-tab="addresses"
        >
          <span className="tabbar-icon">
            {addresses.to.includes("domains") ? <IconGlobe size={21} /> : <IconAlias size={21} />}
          </span>
          <span className="tabbar-label">{addresses.label}</span>
        </Link>
      ) : null}

      <button
        type="button"
        className={`tabbar-item${active === "more" ? " is-active" : ""}`}
        data-tab="more"
        aria-haspopup="dialog"
        onClick={onMore}
      >
        <span className="tabbar-icon">
          <IconMoreHorizontal size={21} />
        </span>
        <span className="tabbar-label">{t("tabbar.more")}</span>
      </button>
    </nav>
  );
}

const THEME_ICON: Record<ThemeChoice, (p: { size?: number }) => React.ReactElement> = {
  system: IconAuto,
  paper: IconSun,
  graphite: IconMoon,
};

/**
 * The "More" sheet: every place the rail reaches that has no tab of its own — the other
 * folders, contacts and settings, the mailbox switcher, theme and sign-out.
 */
export function PhoneMoreSheet({
  onClose,
  mode,
  folders,
  mailboxes,
  currentSearch,
  currentDomain,
  showContacts,
  contactsActive,
  settingsActive,
  accountEmail,
  onSignOut,
}: {
  onClose: () => void;
  mode: MailMode;
  folders: RailFolder[];
  mailboxes: NormalizedMailboxItem[];
  currentSearch: string;
  currentDomain?: string;
  showContacts: boolean;
  contactsActive: boolean;
  settingsActive: boolean;
  accountEmail?: string;
  onSignOut?: () => void;
}) {
  const { choice } = useTheme();
  const go = (to: string) => {
    onClose();
    navigate(to);
  };
  // The inbox has its own tab; spam lives with Archive (its tab row), like on the rail.
  const rest = folders.filter((f) => f.id !== "all" && f.id !== "inbox" && f.id !== "spam");
  const scoped = (currentDomain ?? "").toLowerCase();

  return (
    <BottomSheet className="sheet--quiet more-sheet-panel" title={t("more.title")} subtitle={accountEmail} onClose={onClose}>
      <div className="more-sheet">
        <section className="more-group" aria-label={t("more.folders")}>
          <h3 className="more-group-title">{t("more.folders")}</h3>
          <ul className="more-tiles">
            {rest.map(({ id, to, label, Icon, count, active }) => (
              <li key={id}>
                <button
                  type="button"
                  className={`more-tile${active ? " is-active" : ""}`}
                  aria-current={active ? "page" : undefined}
                  data-folder={id}
                  onClick={() => go(to)}
                >
                  <Icon size={18} />
                  <span className="more-row-label">{label}</span>
                  {count > 0 ? <span className="more-row-count">{count > 999 ? "999+" : count}</span> : null}
                </button>
              </li>
            ))}
          </ul>
        </section>

        {mailboxes.length > 0 ? (
          <section className="more-group" aria-label={t("more.mailboxes")}>
            <h3 className="more-group-title">{t("more.mailboxes")}</h3>
            <ul className="more-list">
              <li>
                <button
                  type="button"
                  className={`more-row${!scoped ? " is-active" : ""}`}
                  aria-current={!scoped ? "true" : undefined}
                  onClick={() => go(buildMailboxScopeHref({ mode, currentSearch, domain: null, alias: null }))}
                >
                  <IconInbox size={18} />
                  <span className="more-row-label">{t("switcher.allMailboxes")}</span>
                  {!scoped ? <IconCheck size={15} /> : null}
                </button>
              </li>
              {mailboxes.map((m) => {
                const on = scoped !== "" && (m.key.toLowerCase() === scoped || m.name.toLowerCase() === scoped);
                return (
                  <li key={m.key}>
                    <button
                      type="button"
                      className={`more-row${on ? " is-active" : ""}`}
                      aria-current={on ? "true" : undefined}
                      onClick={() => go(buildMailboxScopeHref({ mode, currentSearch, domain: m.key, alias: null }))}
                    >
                      <IconGlobe size={18} />
                      <span className="more-row-label">{m.displayLabel || m.name}</span>
                      {m.unread > 0 ? <span className="more-row-count">{m.unread}</span> : null}
                      {on ? <IconCheck size={15} /> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        <section className="more-group" aria-label={t("more.places")}>
          <h3 className="more-group-title">{t("more.places")}</h3>
          <ul className="more-list">
            {showContacts ? (
              <li>
                <button
                  type="button"
                  className={`more-row${contactsActive ? " is-active" : ""}`}
                  aria-current={contactsActive ? "page" : undefined}
                  onClick={() => go("/settings/contacts")}
                >
                  <IconUsers size={18} />
                  <span className="more-row-label">{t("shell.contacts")}</span>
                </button>
              </li>
            ) : null}
            <li>
              <button
                type="button"
                className={`more-row${settingsActive ? " is-active" : ""}`}
                aria-current={settingsActive ? "page" : undefined}
                onClick={() => go("/settings")}
              >
                <IconGear size={18} />
                <span className="more-row-label">{t("nav.settings")}</span>
              </button>
            </li>
            <li>
              <button type="button" className="more-row" onClick={() => go("/settings/account")}>
                <IconUser size={18} />
                <span className="more-row-label">{t("more.account")}</span>
              </button>
            </li>
          </ul>
        </section>

        <section className="more-group" aria-label={t("more.theme")}>
          <h3 className="more-group-title">{t("more.theme")}</h3>
          <div className="more-theme" role="radiogroup" aria-label={t("more.theme")}>
            {THEME_CHOICES.map((c) => {
              const Icon = THEME_ICON[c];
              return (
                <button
                  key={c}
                  type="button"
                  role="radio"
                  aria-checked={choice === c}
                  className={`more-theme-opt${choice === c ? " is-active" : ""}`}
                  onClick={() => setTheme(c)}
                >
                  <Icon size={16} />
                  <span>{t(`theme.${c}`)}</span>
                </button>
              );
            })}
          </div>
        </section>

        {onSignOut ? (
          <button
            type="button"
            className="more-row more-signout"
            onClick={() => {
              onClose();
              onSignOut();
            }}
          >
            <IconLogOut size={18} />
            <span className="more-row-label">{t("saas.signOut")}</span>
          </button>
        ) : null}
      </div>
    </BottomSheet>
  );
}
