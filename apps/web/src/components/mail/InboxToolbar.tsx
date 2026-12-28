import { useState, type ReactNode } from "react";
import { t } from "../../lib/i18n";
import type { View } from "../../lib/mailviews";
import { IconCheck, IconMailCheck, IconMoreHorizontal, IconSearch } from "../Icons";
import { BottomSheet } from "../ui";
import { PhoneAccountAvatar } from "../shell/AccountMenu";

/**
 * The list's one header (Layout A): the folder's name with the search that filters it,
 * the address scope with the unread count, and the tabs. Everything that used to be a row
 * of pills (unread only, threads, mark all read, clear filters, label filter) sits behind
 * the single "list options" button; labels keep their own popover beside it.
 */
export function InboxToolbar({
  title,
  search,
  onSearchChange,
  onSearchSubmit,
  onSearchClear,
  switcher,
  view,
  total,
  unreadCount,
  threaded,
  hasActiveFilters,
  onToggleUnread,
  onToggleThreaded,
  onMarkAllRead,
  onClearFilters,
  labelsMenu,
  mobileLabelsContent,
  chips,
  tabs,
  actions,
  extraOptions,
  threadedByDefault = true,
}: {
  title: string;
  search: string;
  onSearchChange: (value: string) => void;
  onSearchSubmit: () => void;
  onSearchClear: () => void;
  switcher?: ReactNode;
  view: View;
  total: number;
  unreadCount: number;
  threaded: boolean;
  hasActiveFilters: boolean;
  onToggleUnread: () => void;
  onToggleThreaded: () => void;
  onMarkAllRead: () => void;
  onClearFilters: () => void;
  labelsMenu?: ReactNode;
  mobileLabelsContent?: ReactNode;
  chips?: ReactNode;
  tabs?: ReactNode;
  /** Icon actions that sit beside "list options" (refresh, empty trash …). */
  actions?: ReactNode;
  /** Extra rows at the end of the list options sheet; `close` dismisses the sheet. */
  extraOptions?: (close: () => void) => ReactNode;
  /** Whether threads are this list's resting state (the options dot marks a departure from it). */
  threadedByDefault?: boolean;
}) {
  const [optionsOpen, setOptionsOpen] = useState(false);

  const canToggleUnread = view === "all" || view === "unread";
  const hasSecondaryFilter = view === "unread" || threaded !== threadedByDefault || hasActiveFilters;

  return (
    <div className="list-head">
      <div className="list-head-top">
        <h1 className="list-title">{title}</h1>
        <form
          className="list-search"
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            onSearchSubmit();
          }}
        >
          <IconSearch size={14} />
          <input
            data-mail-search
            type="search"
            aria-label={t("inbox.searchPlaceholder")}
            placeholder={t("inbox.searchShort")}
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
          />
          {search ? (
            <button
              type="button"
              className="list-search-clear"
              aria-label={t("common.clearSearch")}
              onClick={onSearchClear}
            >
              ✕
            </button>
          ) : (
            <kbd aria-hidden="true">/</kbd>
          )}
        </form>
        <PhoneAccountAvatar />
      </div>

      <div className="list-head-meta">
        {switcher}
        {unreadCount > 0 ? (
          <span className="list-unread">· {t("inbox.unreadSummary", { n: unreadCount })}</span>
        ) : null}
        {chips}
        <span className="list-head-spacer" />
        {labelsMenu ? <span className="list-head-labels">{labelsMenu}</span> : null}
        {actions}
        <button
          type="button"
          className={`icon-btn list-options-btn${hasSecondaryFilter ? " is-active" : ""}`}
          aria-haspopup="dialog"
          aria-expanded={optionsOpen}
          aria-label={t("inbox.listOptions")}
          title={t("inbox.listOptions")}
          onClick={() => setOptionsOpen(true)}
        >
          <IconMoreHorizontal size={17} />
          {hasSecondaryFilter ? <span className="list-options-dot" aria-hidden="true" /> : null}
        </button>
      </div>

      {tabs}

      <BottomSheet
        open={optionsOpen}
        title={t("inbox.listOptions")}
        subtitle={total > 0 ? `${total}` : undefined}
        onClose={() => setOptionsOpen(false)}
      >
        <div className="sheet-filter-stack">
          <div className="sheet-filter-toggles">
            {canToggleUnread ? (
              <button
                type="button"
                className={`sheet-filter-row${view === "unread" ? " is-active" : ""}`}
                aria-pressed={view === "unread"}
                onClick={() => {
                  onToggleUnread();
                  setOptionsOpen(false);
                }}
              >
                <span>
                  {t("inbox.unreadOnly")}
                  {unreadCount > 0 ? ` (${unreadCount})` : ""}
                </span>
                {view === "unread" ? <IconCheck size={15} /> : null}
              </button>
            ) : null}

            <button
              type="button"
              className={`sheet-filter-row${threaded ? " is-active" : ""}`}
              aria-pressed={threaded}
              onClick={() => {
                onToggleThreaded();
                setOptionsOpen(false);
              }}
            >
              <span>{t("inbox.threaded")}</span>
              {threaded ? <IconCheck size={15} /> : null}
            </button>

            {unreadCount > 0 ? (
              <button
                type="button"
                className="sheet-filter-row"
                onClick={() => {
                  onMarkAllRead();
                  setOptionsOpen(false);
                }}
              >
                <span className="row g-8">
                  <IconMailCheck size={15} />
                  {t("inbox.markAllRead")}
                </span>
              </button>
            ) : null}

            {hasActiveFilters ? (
              <button
                type="button"
                className="sheet-filter-row"
                onClick={() => {
                  onClearFilters();
                  setOptionsOpen(false);
                }}
              >
                <span>{t("inbox.clearFilters")}</span>
              </button>
            ) : null}

            {extraOptions ? extraOptions(() => setOptionsOpen(false)) : null}
          </div>

          {mobileLabelsContent ? (
            <div className="sheet-filter-labels">{mobileLabelsContent}</div>
          ) : null}
        </div>
      </BottomSheet>
    </div>
  );
}
