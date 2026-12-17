import { useEffect, useMemo } from "react";
import type { MessageCounters } from "@mailvault/shared";
import { api } from "../../lib/api";
import { useAsync } from "../../lib/useAsync";
import { selectableMailboxes } from "../../lib/mailboxes";
import { navigate } from "../../lib/router";
import { t } from "../../lib/i18n";
import { NEW_MAIL_EVENT } from "../../lib/live";
import { IconGlobe, IconInbox } from "../Icons";

/**
 * The mailboxes, in the rail, where switching between them is navigation.
 *
 * They used to sit in a dropdown inside the inbox toolbar, which meant the thing the owner
 * does most — "show me this domain's mail" — was filed under filtering beside the search box,
 * and could only carry a name because a `select` sizes itself to its longest option. As a
 * list they can carry the unread count too, which is the fact the dropdown was hiding.
 *
 * Only domains that can actually receive are offered: an empty list for a broken mailbox is a
 * mystery, while a missing entry with a reason on the Domains screen is not.
 */
export function MailboxRail({
  current,
  counters: externalCounters,
}: {
  current?: string;
  counters?: MessageCounters | null;
}) {
  const domains = useAsync(() => api.listDomains(), []);
  const fetchedCounters = useAsync(
    () => (externalCounters !== undefined ? Promise.resolve(externalCounters) : api.messageCounters()),
    [externalCounters !== undefined],
  );
  const countersData = externalCounters !== undefined ? externalCounters : fetchedCounters.data;

  useEffect(() => {
    if (externalCounters !== undefined) return;
    const refresh = () => fetchedCounters.reload();
    window.addEventListener(NEW_MAIL_EVENT, refresh);
    window.addEventListener("mailvault:counters-changed", refresh);
    return () => {
      window.removeEventListener(NEW_MAIL_EVENT, refresh);
      window.removeEventListener("mailvault:counters-changed", refresh);
    };
  }, [externalCounters !== undefined, fetchedCounters.reload]);

  const mailboxes = useMemo(
    () =>
      selectableMailboxes(
        (domains.data?.items ?? []).map((d) => ({ domainId: d.id, name: d.name, mailStatus: d.mailStatus })),
        current,
      ),
    [domains.data, current],
  );

  if (mailboxes.length === 0) return null;
  const totalUnread = countersData?.inbox.unread ?? 0;

  return (
    <nav className="rail-mailboxes" aria-label={t("rail.mailboxes")}>
      <span className="rail-heading">{t("rail.mailboxes")}</span>
      <ul>
        <li>
          <button
            type="button"
            className={current ? "" : "active"}
            aria-current={current ? undefined : "page"}
            onClick={() => navigate("/inbox")}
          >
            <IconInbox size={14} />
            <span className="mbx-name">{t("inbox.allMailboxes")}</span>
            {totalUnread > 0 ? <span className="mbx-count">{totalUnread}</span> : null}
          </button>
        </li>
        {mailboxes.map((m) => {
          const unread = countersData?.mailboxes.find((b) => b.domainId === m.domainId)?.unread ?? 0;
          return (
            <li key={m.domainId}>
              <button
                type="button"
                className={current === m.domainId ? "active" : ""}
                aria-current={current === m.domainId ? "page" : undefined}
                onClick={() => navigate(`/inbox?domain=${m.domainId}`)}
              >
                <IconGlobe size={14} />
                <span className="mbx-name">{m.name}</span>
                {unread > 0 ? <span className="mbx-count">{unread}</span> : null}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
