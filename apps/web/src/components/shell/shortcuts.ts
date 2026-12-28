import { buildFolderHref } from "../../lib/mail-adapter";

/** The shortcut sheet (?), in three groups. Keys are shown as typed; "g i" means g, then i. */
export const SHORTCUT_GROUPS: Array<{ title: string; keys: Array<[string, string]> }> = [
  {
    title: "help.groupGeneral",
    keys: [
      ["⌘K", "help.palette"],
      ["⌘ ,", "nav.settings"],
      ["/", "help.search"],
      ["c", "help.compose"],
      ["?", "help.help"],
    ],
  },
  {
    title: "help.groupGo",
    keys: [
      ["g i", "nav.inbox"],
      ["g s", "inbox.starredTab"],
      ["g t", "inbox.sentTab"],
      ["g a", "shell.archive"],
      ["g ,", "nav.settings"],
    ],
  },
  {
    title: "help.groupMail",
    keys: [
      ["j / k", "help.move"],
      ["r", "help.reply"],
      ["a", "msg.replyAll"],
      ["f", "help.forward"],
      ["e", "reader.done"],
      ["h", "reader.snooze"],
      ["l", "reader.label"],
      ["#", "reader.delete"],
      ["x", "help.select"],
      ["s", "help.star"],
      ["u", "help.unread"],
    ],
  },
];

/** How long after `g` the second key of a go-to shortcut is still read as one. */
export const GO_PREFIX_MS = 1200;

/** Where "g <key>" goes, keeping the address/domain scope the list is in. */
export function goShortcutTarget(
  key: string,
  mode: "owner" | "byoc",
  currentSearch: string,
): string | null {
  if (key === ",") return "/settings";
  const folder: Record<string, { owner: string; byoc: string }> = {
    i: { owner: "all", byoc: "inbox" },
    s: { owner: "starred", byoc: "starred" },
    t: { owner: "sent", byoc: "sent" },
    a: { owner: "archived", byoc: "archived" },
  };
  const target = folder[key.toLowerCase()];
  return target ? buildFolderHref(mode, currentSearch, target[mode]) : null;
}
