import { useState, type ReactNode } from "react";
import { MQ_BELOW_DESKTOP } from "../../lib/breakpoints";
import { t } from "../../lib/i18n";
import { useMediaQuery } from "../../lib/useMediaQuery";
import type { View } from "../../lib/mailviews";
import { IconCheck, IconCompose, IconFilter, IconMailCheck, IconRefresh } from "../Icons";
import { BottomSheet } from "../ui";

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
  onCompose,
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
  onCompose: () => void;
  onRefresh: () => void;
  onClearFilters: () => void;
  labelsMenu?: ReactNode;
  mobileLabelsContent?: ReactNode;
}) {
  const belowDesktop = useMediaQuery(MQ_BELOW_DESKTOP);
  const [filterOpen, setFilterOpen] = useState(false);

  const canToggleUnread = view === "all" || view === "unread";
  const hasSecondaryFilter = view === "unread" || !threaded || hasActiveFilters;

  return (
    <div className="inbox-bar">
      <div className="inbox-bar-left">{switcher}</div>

      <div className="inbox-bar-right">
        {!belowDesktop ? (
          <>
            <button
              type="button"
              className="primary small inbox-compose-btn"
              onClick={onCompose}
              aria-label={t("inbox.compose")}
            >
              <IconCompose size={15} />
              <span>{t("inbox.compose")}</span>
            </button>
            {canToggleUnread ? (
              <button
                type="button"
                className={`small ghost${view === "unread" ? " active" : ""}`}
                aria-pressed={view === "unread"}
                onClick={onToggleUnread}
              >
                {t("inbox.unreadOnly")}
                {unreadCount > 0 ? ` (${unreadCount})` : ""}
              </button>
            ) : null}

            {labelsMenu}

            <button
              type="button"
              className={`small ghost${threaded ? " active" : ""}`}
              aria-pressed={threaded}
              onClick={onToggleThreaded}
            >
              {t("inbox.threaded")}
            </button>

            {unreadCount > 0 ? (
              <button type="button" className="small ghost" onClick={onMarkAllRead}>
                {t("inbox.markAllRead")}
              </button>
            ) : null}

            {hasActiveFilters ? (
              <button type="button" className="small ghost" onClick={onClearFilters}>
                {t("inbox.clearFilters")}
              </button>
            ) : null}

            {total > 0 ? <span className="inbox-bar-count mono">{total}</span> : null}

            <button
              type="button"
              className="icon-btn"
              onClick={onRefresh}
              disabled={loading}
              aria-label={t("common.refresh")}
              title={t("common.refresh")}
            >
              <IconRefresh size={16} />
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className={`inbox-filter-btn${hasSecondaryFilter ? " is-active" : ""}`}
              aria-haspopup="dialog"
              aria-expanded={filterOpen}
              aria-label={t("inbox.filterView")}
              onClick={() => setFilterOpen(true)}
            >
              <IconFilter size={15} />
              <span>{t("inbox.filterShort")}</span>
              {hasSecondaryFilter ? <span className="inbox-filter-dot" aria-hidden="true" /> : null}
            </button>

            <button
              type="button"
              className="primary mobile-compose-fab"
              onClick={onCompose}
              aria-label={t("inbox.compose")}
              title={t("inbox.compose")}
            >
              <IconCompose size={18} />
              <span>{t("inbox.compose")}</span>
            </button>

            <BottomSheet
              open={filterOpen}
              title={t("inbox.filterView")}
              subtitle={total > 0 ? `${total}` : undefined}
              onClose={() => setFilterOpen(false)}
            >
              <div className="sheet-filter-stack">
                <div className="sheet-filter-toggles">
                  <button
                    type="button"
                    className="sheet-filter-row"
                    disabled={loading}
                    onClick={() => {
                      onRefresh();
                      setFilterOpen(false);
                    }}
                  >
                    {t("common.refresh")}
                    <IconRefresh size={16} />
                  </button>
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
                      <span className="row" style={{ gap: 8 }}>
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
          </>
        )}
      </div>
    </div>
  );
}
