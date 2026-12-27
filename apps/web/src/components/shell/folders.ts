import type { MessageCounters } from "@mailvault/shared";
import { t } from "../../lib/i18n";
import { buildFolderHref } from "../../lib/mail-adapter";
import type { ByocFolder, ByocMailboxCounts } from "../../pages/ByocMailbox";
import {
  IconArchive,
  IconClock,
  IconInbox,
  IconSent,
  IconShieldAlert,
  IconStar,
  IconTrash,
} from "../Icons";
import type { RailFolder } from "./WorkspaceRail";

/** Folders of the owner mailbox, each keeping the current domain/alias/search scope. */
export function buildOwnerFolders({
  path,
  activeView,
  searchString,
  counters,
}: {
  path: string;
  activeView: string;
  searchString: string;
  counters: MessageCounters | null;
}): RailFolder[] {
  return [
    {
      id: "all",
      to: buildFolderHref("owner", searchString, "all"),
      label: t("nav.inbox"),
      Icon: IconInbox,
      folderTone: "inbox",
      count: counters?.inbox?.unread ?? 0,
      unreadStyle: true,
      active: (path === "/inbox" || path === "/") && (activeView === "all" || activeView === "unread"),
    },
    {
      id: "starred",
      to: buildFolderHref("owner", searchString, "starred"),
      label: t("inbox.starredTab"),
      Icon: IconStar,
      folderTone: "starred",
      count: counters?.starred?.total ?? 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "starred",
    },
    {
      id: "snoozed",
      to: buildFolderHref("owner", searchString, "snoozed"),
      label: t("inbox.snoozedTab"),
      Icon: IconClock,
      folderTone: "snoozed",
      count: counters?.snoozed?.total ?? 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "snoozed",
    },
    {
      id: "sent",
      to: buildFolderHref("owner", searchString, "sent"),
      label: t("inbox.sentTab"),
      Icon: IconSent,
      folderTone: "sent",
      count: 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "sent",
    },
    {
      id: "archived",
      to: buildFolderHref("owner", searchString, "archived"),
      label: t("inbox.filed"),
      Icon: IconArchive,
      folderTone: "filed",
      count: counters?.filed?.total ?? 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "archived",
    },
    {
      id: "spam",
      to: buildFolderHref("owner", searchString, "spam"),
      label: t("inbox.spamTab"),
      Icon: IconShieldAlert,
      folderTone: "spam",
      count: counters?.spam?.total ?? 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "spam",
    },
    {
      id: "trash",
      to: buildFolderHref("owner", searchString, "trash"),
      label: t("inbox.trashTab"),
      Icon: IconTrash,
      folderTone: "trash",
      count: counters?.trash?.total ?? 0,
      unreadStyle: false,
      active: path === "/inbox" && activeView === "trash",
    },
  ];
}

/** Folders of a BYOC node's mailbox. */
export function buildByocFolders({
  byocFolder,
  searchString,
  counts: byocCounts,
}: {
  byocFolder: ByocFolder;
  searchString: string;
  counts: ByocMailboxCounts;
}): RailFolder[] {
  return [
    {
      id: "inbox",
      to: buildFolderHref("byoc", searchString, "inbox"),
      label: t("byocmail.navInbox"),
      Icon: IconInbox,
      folderTone: "inbox",
      count: byocCounts.unread,
      unreadStyle: byocCounts.unread > 0,
      active: byocFolder === "inbox" || byocFolder === "unread",
    },
    {
      id: "starred",
      to: buildFolderHref("byoc", searchString, "starred"),
      label: t("byocmail.navStarred"),
      Icon: IconStar,
      folderTone: "starred",
      count: byocCounts.starred,
      unreadStyle: false,
      active: byocFolder === "starred",
    },
    {
      id: "sent",
      to: buildFolderHref("byoc", searchString, "sent"),
      label: t("inbox.sentTab"),
      Icon: IconSent,
      folderTone: "sent",
      count: byocCounts.sent,
      unreadStyle: false,
      active: byocFolder === "sent",
    },
    {
      id: "archived",
      to: buildFolderHref("byoc", searchString, "archived"),
      label: t("byocmail.navArchived"),
      Icon: IconArchive,
      folderTone: "filed",
      count: byocCounts.archived,
      unreadStyle: false,
      active: byocFolder === "archived",
    },
    {
      id: "spam",
      to: buildFolderHref("byoc", searchString, "spam"),
      label: t("inbox.spamTab"),
      Icon: IconShieldAlert,
      folderTone: "spam",
      count: byocCounts.spam,
      unreadStyle: false,
      active: byocFolder === "spam",
    },
    {
      id: "trash",
      to: buildFolderHref("byoc", searchString, "trash"),
      label: t("byocmail.navTrash"),
      Icon: IconTrash,
      folderTone: "trash",
      count: byocCounts.trash,
      unreadStyle: false,
      active: byocFolder === "trash",
    },
  ];
}
