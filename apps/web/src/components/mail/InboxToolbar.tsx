import { useState, type ReactNode } from "react";
import { t } from "../../lib/i18n";
import type { View } from "../../lib/mailviews";
import { IconCheck, IconFilter, IconMailCheck, IconRefresh } from "../Icons";
import { BottomSheet } from "../ui";

/**
 * Compact single-row Meridian Stream Header (`50px` tall).
 * Lives strictly inside the Message Stream column (Column 2) so it aligns horizontally
 * with the Reading Canvas top action bar (Column 3) — zero sprawling multi-row Gmail toolbars.
 */
export function InboxToolbar({
  switcher,
  view,
  total,
  unreadCount,
  loading,
  threaded,
  hasActiveFilters,
  onToggleUnread,
  onToggleThreaded,
  onMarkAllRead,
  onRefresh,
  onClearFilters,
  labelsMenu,
  mobileLabelsContent,
}: {
  switcher?: ReactNode;
  view: View;
  total: number;
  unreadCount: number;
  loading: boolean;
  threaded: boolean;
  hasActiveFilters: boolean;
  onToggleUnread: () => void;
  onToggleThreaded: () => void;
  onMarkAllRead: () => void;
  onRefresh: () => void;
  onClearFilters: () => void;
  labelsMenu?: ReactNode;
  mobileLabelsContent?: ReactNode;
}) {
  const [filterOpen, setFilterOpen] = useState(false);

  const canToggleUnread = view === "all" || view === "unread";
  const hasSecondaryFilter = view === "unread" || !threaded || hasActiveFilters;

  return (
    <div className="inbox-bar">
      <div className="inbox-bar-left">{switcher}</div>

      <div className="inbox-bar-right">
        {canToggleUnread ? (
          <button
            type="button"
            className={`stream-pill-btn${view === "unread" ? " active" : ""}`}
            aria-pressed={view === "unread"}
            onClick={onToggleUnread}
          >
            {t("inbox.unreadOnly")}
            {unreadCount > 0 ? <span className="mono">({unreadCount})</span> : null}
          </button>
        ) : null}

        <button
          type="button"
          className={`stream-pill-btn stream-desktop-only${threaded ? " active" : ""}`}
          aria-pressed={threaded}
          onClick={onToggleThreaded}
        >
          {t("inbox.threaded")}
        </button>

        <span className="stream-desktop-labels">{labelsMenu}</span>

        <button
          type="button"
          className={`inbox-filter-btn${hasSecondaryFilter ? " is-active" : ""}`}
          aria-haspopup="dialog"
          aria-expanded={filterOpen}
          aria-label={t("inbox.filterView")}
          title={t("inbox.filterView")}
          onClick={() => setFilterOpen(true)}
        >
          <IconFilter size={14} />
          {hasSecondaryFilter ? <span className="inbox-filter-dot" aria-hidden="true" /> : null}
        </button>

        <button
          type="button"
          className="icon-btn"
          onClick={onRefresh}
          disabled={loading}
          aria-label={t("common.refresh")}
          title={t("common.refresh")}
        >
          <IconRefresh size={15} />
        </button>

        <BottomSheet
          open={filterOpen}
          title={t("inbox.filterView")}
          subtitle={total > 0 ? `${total}` : undefined}
          onClose={() => setFilterOpen(false)}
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
                    setFilterOpen(false);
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
                  setFilterOpen(false);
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
                    setFilterOpen(false);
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
                    setFilterOpen(false);
                  }}
                >
                  <span>{t("inbox.clearFilters")}</span>
                </button>
              ) : null}
            </div>

            {mobileLabelsContent ? (
              <div className="sheet-filter-labels">{mobileLabelsContent}</div>
            ) : null}
          </div>
        </BottomSheet>
      </div>
    </div>
  );
}
