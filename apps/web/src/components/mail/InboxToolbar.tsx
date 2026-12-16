import type { ReactNode } from "react";
import type { MessageCounters } from "@mailvault/shared";
import { VIEW_LABEL, type View } from "../../lib/mailviews";
import { t } from "../../lib/i18n";
import { IconRefresh } from "../Icons";

/**
 * Single calm 48px Gmail action bar inside the Mail Sheet.
 * Search lives exclusively in the top pill bar; folders live exclusively in the left rail/drawer.
 */
export function InboxToolbar({
  view,
  onView,
  counters,
  grouped,
  onGrouped,
  onRefresh,
  onMarkAllRead,
  labelsSlot,
}: {
  view: View;
  onView: (v: View) => void;
  counters: MessageCounters | null;
  q: string;
  onQ: (v: string) => void;
  search: string;
  onSearch: (v: string) => void;
  mailboxes: Array<{ domainId: string; name: string; mailStatus: string }>;
  domainId?: string;
  aliasId?: string;
  grouped: boolean;
  onGrouped: (next: boolean) => void;
  onRefresh: () => void;
  onMarkAllRead: () => void;
  mailboxPicker: boolean;
  hideFolderTabs?: boolean;
  labelsSlot?: ReactNode;
}) {
  const unread = counters?.inbox?.unread ?? 0;

  return (
    <div className="inbox-bar">
      <div className="inbox-bar-left">
        <button
          type="button"
          className="icon-btn"
          title={t("common.refresh")}
          aria-label={t("common.refresh")}
          onClick={onRefresh}
        >
          <IconRefresh size={17} />
        </button>

        {view === "all" || view === "unread" ? (
          <button
            type="button"
            className={`small ${view === "unread" ? "tonal" : "ghost"}`}
            onClick={() => onView(view === "unread" ? "all" : "unread")}
          >
            {t("inbox.unreadOnly")}
            {unread > 0 ? ` (${unread})` : ""}
          </button>
        ) : (
          <span style={{ fontWeight: 650, fontSize: 14, paddingLeft: 4 }}>
            {t(VIEW_LABEL[view])}
          </span>
        )}
      </div>

      <div className="inbox-bar-right">
        {labelsSlot}
        <button
          type="button"
          className={`small ${grouped ? "tonal" : "ghost"}`}
          aria-pressed={grouped}
          onClick={() => onGrouped(!grouped)}
        >
          {t("inbox.threaded")}
        </button>
        {unread > 0 && (view === "all" || view === "unread") ? (
          <button type="button" className="small ghost" onClick={onMarkAllRead}>
            {t("inbox.markAllRead")}
          </button>
        ) : null}
      </div>
    </div>
  );
}
