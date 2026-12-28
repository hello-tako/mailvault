import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type {
  Alias,
  ByocMailboxAlias,
  ByocMailboxDomainStat,
  ByocMailboxMessage,
  Domain,
  InboxCategoryTab,
  MessageSummary,
} from "@mailvault/shared";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { relativeTime, senderName } from "../lib/format";
import { lang, setLang, t, type Lang } from "../lib/i18n";
import { NEW_MAIL_EVENT } from "../lib/live";
import { extractDomainFromAddress, type NormalizedMailboxItem } from "../lib/mail-adapter";
import { navigate } from "../lib/router";
import { setTheme, theme, themeName } from "../lib/theme";
import {
  filterSettingsPages,
  settingsHref,
  type SettingsPageDef,
} from "../pages/settings/registry";
import {
  IconAlias,
  IconArchive,
  IconAuto,
  IconCompose,
  IconReceipt,
  IconCopy,
  IconGear,
  IconGlobe,
  IconInbox,
  IconLogOut,
  IconMoon,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSliders,
  IconSun,
  IconTag,
} from "./Icons";
import type { RailFolder } from "./shell/AppRail";
import { DomainBadge } from "./ui";

/**
 * ⌘K — the one way to go anywhere and do anything.
 *
 * Empty, it lists every place: folders, addresses, every Settings page, then commands
 * (compose, theme, language, copy the latest code, shortcuts). Typed, the first row is
 * always "search mail for …", followed by matching mail, addresses, domains, settings
 * pages and commands. On phones the same list opens as a bottom sheet from the command bar
 * and starts with folders, addresses and Settings, which is how a phone navigates at all.
 */

interface Item {
  id: string;
  group: string;
  label: string;
  sub?: string;
  icon?: ReactNode;
  chip?: string;
  keys?: string[];
  count?: number;
  run: () => void;
}

const CATEGORY_KEYS: Array<[InboxCategoryTab, string]> = [
  ["primary", "inbox.catPrimary"],
  ["updates", "inbox.catUpdates"],
  ["finance", "inbox.catFinance"],
  ["promotions", "inbox.catPromotions"],
  ["social", "inbox.catSocialShort"],
];

export function CommandPalette({
  onClose,
  variant = "dialog",
  controlPlaneOnly = false,
  ownerDomains = [],
  byocDomains = [],
  byocAliases = [],
  folders = [],
  settingsPages = [],
  onCompose,
  onHelp,
  onSignOut,
  focusSearch = false,
}: {
  onClose: () => void;
  variant?: "dialog" | "sheet";
  /** Open the sheet with the keyboard up: the phone "Search" tab wants to type straight away. */
  focusSearch?: boolean;
  controlPlaneOnly?: boolean;
  ownerDomains?: NormalizedMailboxItem[];
  byocDomains?: ByocMailboxDomainStat[];
  byocAliases?: ByocMailboxAlias[];
  folders?: RailFolder[];
  settingsPages?: SettingsPageDef[];
  onCompose?: () => void;
  onHelp?: () => void;
  onSignOut?: () => void;
}) {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<MessageSummary[]>([]);
  const [aliases, setAliases] = useState<Alias[]>([]);
  const [domains, setDomains] = useState<Domain[]>([]);
  const [byocMessages, setByocMessages] = useState<ByocMailboxMessage[]>([]);
  const [latestCode, setLatestCode] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const sheet = variant === "sheet";

  useEffect(() => {
    // A sheet opened by a tap must not throw the keyboard over the list it just showed.
    if (!sheet || focusSearch) inputRef.current?.focus();
    const onWinKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onWinKey);
    return () => window.removeEventListener("keydown", onWinKey);
  }, [onClose, sheet, focusSearch]);

  // The newest one-time code, so "copy the latest OTP" is one keystroke from anywhere.
  useEffect(() => {
    if (controlPlaneOnly) return;
    let alive = true;
    api
      .listMessages({ limit: 20, filter: "all" })
      .then((res) => {
        if (!alive) return;
        const withCode = res.items.find((m) => Boolean(m.primaryCode));
        setLatestCode(withCode?.primaryCode ?? null);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [controlPlaneOnly]);

  const query = q.trim();

  useEffect(() => {
    if (query.length < 1) {
      setMessages([]);
      setAliases([]);
      setDomains([]);
      setByocMessages([]);
      setBusy(false);
      return;
    }
    const id = ++seq.current;
    setBusy(true);
    const timer = window.setTimeout(() => {
      if (controlPlaneOnly) {
        api
          .byocListMessages({ folder: "all", q: query, limit: 8 })
          .then((res) => {
            if (id !== seq.current) return;
            setByocMessages(res.items);
          })
          .catch(() => {
            if (id === seq.current) setByocMessages([]);
          })
          .finally(() => {
            if (id === seq.current) setBusy(false);
          });
        return;
      }

      Promise.all([
        api.listMessages({ q: query, limit: 6, filter: "all" }).catch(() => null),
        api.listAliases(query, "all").catch(() => null),
        api.listDomains().catch(() => null),
      ])
        .then(([m, a, d]) => {
          if (id !== seq.current) return;
          setMessages(m?.items ?? []);
          setAliases(a?.items ?? []);
          setDomains(
            (d?.items ?? [])
              .filter((x) => x.name.toLowerCase().includes(query.toLowerCase()))
              .slice(0, 5),
          );
        })
        .finally(() => {
          if (id === seq.current) setBusy(false);
        });
    }, 160);
    return () => window.clearTimeout(timer);
  }, [controlPlaneOnly, query]);

  const items = useMemo<Item[]>(() => {
    const other = theme() === "paper" ? "graphite" : "paper";
    const otherLang: Lang = lang() === "vi" ? "en" : "vi";
    const gFolders = t("pal.group.folders");
    const gAddresses = t("pal.group.addresses");
    const gActions = t("pal.group.actions");
    const gSettings = t("pal.group.settings");

    // Spam and Trash ride with Archive on a phone, exactly as on the rail.
    const folderItems: Item[] = (sheet
      ? folders.filter((f) => f.id !== "spam" && f.id !== "trash")
      : folders
    ).map((f) => ({
      id: `folder-${f.id}`,
      group: gFolders,
      label: sheet && f.id === "archived" ? t("shell.archiveGroup") : f.label,
      icon: <f.Icon size={16} />,
      count: f.unreadStyle || f.id === "snoozed" ? f.count : undefined,
      run: () => navigate(f.to),
    }));

    const addressItems: Item[] = controlPlaneOnly
      ? byocDomains.map((d) => ({
          id: `mbx-byoc-${d.domain}`,
          group: gAddresses,
          label:
            d.displayLabel && d.displayLabel !== d.domain ? `${d.displayLabel} (${d.domain})` : d.domain,
          icon: <DomainBadge name={d.domain} accentColor={d.accentColor} size="sm" />,
          count: d.unread,
          run: () => navigate(`/inbox?domain=${encodeURIComponent(d.domain.toLowerCase())}`),
        }))
      : ownerDomains.flatMap((m) => {
          const domainRow: Item = {
            id: `mbx-owner-${m.key}`,
            group: gAddresses,
            label: m.displayLabel && m.displayLabel !== m.name ? `${m.displayLabel} (${m.name})` : m.name,
            sub: t("pal.openMailbox"),
            icon: <DomainBadge name={m.name} accentColor={m.accentColor} size="sm" />,
            count: m.unread,
            run: () => navigate(`/inbox?domain=${encodeURIComponent(m.key)}`),
          };
          const aliasRows: Item[] = m.aliases
            .filter((a) => a.status !== "deleted")
            .slice(0, 8)
            .map((a) => ({
              id: `mbx-alias-${a.key}`,
              group: gAddresses,
              label: a.address,
              sub: a.label ?? t("pal.addressSub"),
              icon: <IconAlias size={16} />,
              count: a.unread,
              run: () =>
                navigate(`/inbox?domain=${encodeURIComponent(m.key)}&alias=${encodeURIComponent(a.key)}`),
            }));
          return [domainRow, ...aliasRows];
        });

    const newAddress: Item = controlPlaneOnly
      ? {
          id: "add-domain",
          group: gAddresses,
          label: t("switcher.addDomain"),
          icon: <IconPlus size={16} />,
          run: () => navigate("/onboarding?step=2&addDomain=1"),
        }
      : {
          id: "new-alias",
          group: gAddresses,
          label: t("shell.newAddress"),
          icon: <IconPlus size={16} />,
          keys: ["N"],
          run: () => navigate("/settings/addresses?new=1"),
        };

    const settingsItems: Item[] = settingsPages.map((p) => ({
      id: `settings-${p.id}`,
      group: gSettings,
      label: t("pal.settingsCrumb", { page: t(p.label) }),
      icon: <IconGear size={16} />,
      run: () => navigate(settingsHref(p.id)),
    }));

    const actionItems: Item[] = [
      ...(!controlPlaneOnly
        ? [{ id: "ledger", group: gFolders, label: t("ledger.title"), icon: <IconReceipt size={16} />, run: () => navigate("/ledger") }]
        : []),
      ...(onCompose
        ? [{ id: "compose", group: gActions, label: t("palette.compose"), icon: <IconCompose size={16} />, keys: ["C"], run: onCompose }]
        : []),
      ...(latestCode
        ? [
            {
              id: "copy-otp",
              group: gActions,
              label: t("pal.copyOtp"),
              chip: latestCode,
              icon: <IconCopy size={16} />,
              run: () => {
                void copyText(latestCode).then(() => setCopied(latestCode));
              },
            },
          ]
        : []),
      ...(!controlPlaneOnly
        ? [
            {
              id: "refresh",
              group: gActions,
              label: t("common.refresh"),
              icon: <IconRefresh size={16} />,
              run: () => {
                window.dispatchEvent(new Event(NEW_MAIL_EVENT));
                window.dispatchEvent(new Event("mailvault:counters-changed"));
              },
            },
            ...CATEGORY_KEYS.map(([key, label]) => ({
              id: `cat-${key}`,
              group: t("pal.group.filters"),
              label: t("pal.filterCategory", { name: t(label) }),
              icon: <IconTag size={16} />,
              run: () => navigate(`/inbox?cat=${key}`),
            })),
            {
              id: "filter-unread",
              group: t("pal.group.filters"),
              label: t("inbox.unreadOnly"),
              icon: <IconInbox size={16} />,
              run: () => navigate("/inbox?view=unread"),
            },
            {
              id: "sync",
              group: gActions,
              label: t("dom.sync"),
              sub: t("pal.sub.readonly"),
              icon: <IconGlobe size={16} />,
              run: () => navigate("/settings/domains?run=sync"),
            },
            {
              id: "verify",
              group: gActions,
              label: t("dom.verify"),
              sub: t("dom.verifyTitle"),
              icon: <IconGlobe size={16} />,
              run: () => navigate("/settings/domains?run=verify"),
            },
          ]
        : []),
      {
        id: "theme",
        group: gActions,
        label: t("pal.switchTo", { name: themeName(other) }),
        icon: other === "graphite" ? <IconMoon size={16} /> : <IconSun size={16} />,
        run: () => setTheme(other),
      },
      {
        id: "theme-system",
        group: gActions,
        label: t("pal.switchTo", { name: t("theme.system") }),
        icon: <IconAuto size={16} />,
        run: () => setTheme("system"),
      },
      {
        id: "lang",
        group: gActions,
        label: t("pal.switchTo", { name: otherLang === "vi" ? "Tiếng Việt" : "English" }),
        icon: <IconSliders size={16} />,
        run: () => setLang(otherLang),
      },
      ...(onHelp
        ? [{ id: "help", group: gActions, label: t("help.title"), icon: <span className="kbd-glyph">?</span>, keys: ["?"], run: onHelp }]
        : []),
      ...(onSignOut
        ? [{ id: "sign-out", group: gActions, label: t("saas.signOut"), icon: <IconLogOut size={16} />, run: onSignOut }]
        : []),
    ];

    if (!query) {
      if (sheet) {
        return [
          ...folderItems,
          ...addressItems,
          newAddress,
          {
            id: "settings-root",
            group: gSettings,
            label: t("nav.settings"),
            icon: <IconGear size={16} />,
            run: () => navigate("/settings"),
          },
        ];
      }
      return [...folderItems, ...addressItems, newAddress, ...actionItems, ...settingsItems];
    }

    const needle = query.toLowerCase();
    const matches = (c: Item) =>
      c.label.toLowerCase().includes(needle) || (c.sub ?? "").toLowerCase().includes(needle);
    const matchedSettings = filterSettingsPages(settingsPages, query).map((p) => ({
      id: `settings-${p.id}`,
      group: gSettings,
      label: t("pal.settingsCrumb", { page: t(p.label) }),
      icon: <IconGear size={16} />,
      run: () => navigate(settingsHref(p.id)),
    }));
    const matchedPlaces = [...folderItems, ...addressItems, newAddress].filter(matches);
    const matchedActions = actionItems.filter(matches);

    const searchAll: Item = {
      id: "search-mail",
      group: t("pal.group.mail"),
      label: t("pal.searchMail", { q: query }),
      sub: t("pal.searchMailSub"),
      icon: <IconSearch size={16} />,
      keys: ["↵"],
      run: () => navigate(`/inbox?q=${encodeURIComponent(query)}`),
    };

    if (controlPlaneOnly) {
      const foundByoc: Item[] = [
        ...byocMessages.map((m) => ({
          id: `bm-${m.id}`,
          group: t("pal.group.mail"),
          label: m.subject || t("inbox.noSubject"),
          sub: `${m.senderName || m.sender} — ${relativeTime(m.receivedAt)}`,
          icon: <IconArchive size={16} />,
          run: () => navigate(`/inbox?open=${encodeURIComponent(m.id)}`),
        })),
        ...byocAliases
          .filter(
            (a) =>
              a.address.toLowerCase().includes(needle) ||
              (a.label ?? "").toLowerCase().includes(needle) ||
              (a.fromName ?? "").toLowerCase().includes(needle),
          )
          .slice(0, 6)
          .map((a) => {
            const dom = extractDomainFromAddress(a.address);
            const href = dom
              ? `/inbox?domain=${encodeURIComponent(dom)}&alias=${encodeURIComponent(a.address.toLowerCase())}`
              : `/inbox?alias=${encodeURIComponent(a.address.toLowerCase())}`;
            return {
              id: `ba-${a.address}`,
              group: gAddresses,
              label: a.label || a.address,
              sub: a.label ? a.address : undefined,
              icon: <IconAlias size={16} />,
              run: () => navigate(href),
            };
          }),
      ];
      return [searchAll, ...foundByoc, ...matchedPlaces, ...matchedSettings, ...matchedActions];
    }

    const found: Item[] = [
      ...messages.map((m) => ({
        id: `m-${m.id}`,
        group: t("pal.group.mail"),
        label: m.subject || t("inbox.noSubject"),
        sub: `${senderName(m.headerFrom, m.envelopeFrom)} — ${relativeTime(m.receivedAt)}`,
        chip: m.primaryCode ?? undefined,
        run: () => navigate(`/messages/${m.id}`),
      })),
      ...aliases.map((a) => ({
        id: `a-${a.id}`,
        group: gAddresses,
        label: a.label || a.address,
        sub: a.label ? a.address : t("pal.addressSub"),
        icon: <IconAlias size={16} />,
        run: () => navigate(`/settings/addresses/${a.id}`),
      })),
      ...domains.map((d) => ({
        id: `d-${d.id}`,
        group: gSettings,
        label: t("pal.settingsCrumb", { page: `${t("stg.domains")} › ${d.name}` }),
        icon: <IconGlobe size={16} />,
        run: () => navigate(`/settings/domains`),
      })),
    ];
    const seen = new Set<string>();
    return [searchAll, ...found, ...matchedPlaces, ...matchedSettings, ...matchedActions].filter((i) => {
      if (seen.has(i.id)) return false;
      seen.add(i.id);
      return true;
    });
  }, [
    aliases,
    byocAliases,
    byocDomains,
    byocMessages,
    controlPlaneOnly,
    domains,
    folders,
    latestCode,
    messages,
    onCompose,
    onHelp,
    onSignOut,
    ownerDomains,
    query,
    settingsPages,
    sheet,
  ]);

  useEffect(() => setActive(0), [items.length, query]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>("[data-active='true']")
      ?.scrollIntoView({ block: "nearest" });
  }, [active, items.length]);

  function choose(item: Item) {
    if (item.id === "copy-otp") {
      item.run();
      return;
    }
    onClose();
    item.run();
  }

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(onClose, 900);
    return () => window.clearTimeout(timer);
  }, [copied, onClose]);

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
      if (items.length === 0) return;
      e.preventDefault();
      setActive((i) =>
        e.key === "Home"
          ? 0
          : e.key === "End"
            ? items.length - 1
            : (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length,
      );
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const item = items[active];
      if (item) choose(item);
    }
  }

  let lastGroup = "";

  return createPortal(
    <div className={`palette-backdrop${sheet ? " is-sheet" : ""}`} onMouseDown={onClose}>
      <div
        className={`palette${sheet ? " palette--sheet" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={t("pal.title")}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {sheet ? <div className="sheet-handle" aria-hidden="true" /> : null}
        <div className="palette-input">
          <IconSearch size={18} />
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={items[active] ? `pal-opt-${active}` : undefined}
            aria-autocomplete="list"
            value={q}
            placeholder={sheet ? t("shell.searchOrCommand") : t("pal.placeholder")}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onKeyDown}
          />
          {busy ? <span className="spinner" /> : null}
          {!sheet ? <kbd className="palette-esc">esc</kbd> : null}
        </div>

        <div
          className="palette-list"
          id="palette-list"
          role="listbox"
          ref={listRef}
          aria-label={t("pal.results")}
        >
          {items.length === 0 ? (
            <div className="palette-empty">{busy ? t("pal.searching") : t("pal.empty")}</div>
          ) : null}
          {items.map((item, i) => {
            const header = item.group !== lastGroup ? item.group : null;
            lastGroup = item.group;
            const on = i === active;
            return (
              <div key={item.id}>
                {header ? <div className="palette-group">{header}</div> : null}
                <div
                  id={`pal-opt-${i}`}
                  role="option"
                  aria-selected={on}
                  data-active={on}
                  className="palette-opt"
                  // Only a pointer that actually moves picks a row: a list re-rendering under a
                  // resting cursor (or the spot a tap opened the sheet from) must not steal the
                  // highlight from the first row, which Enter runs.
                  onPointerMove={(e) => {
                    if (e.pointerType === "mouse" && active !== i) setActive(i);
                  }}
                  onClick={() => choose(item)}
                >
                  {item.icon ? <span className="palette-opt-icon">{item.icon}</span> : null}
                  <span className="palette-opt-label">{item.label}</span>
                  {item.sub ? <span className="palette-opt-sub">· {item.sub}</span> : null}
                  {item.chip ? (
                    <span className="palette-opt-code">{copied === item.chip ? t("pal.copied", { code: item.chip }) : item.chip}</span>
                  ) : null}
                  {item.count ? <span className="palette-opt-count">{item.count}</span> : null}
                  {item.keys && !sheet ? (
                    <span className="palette-opt-keys">
                      {item.keys.map((k) => (
                        <kbd key={k}>{k}</kbd>
                      ))}
                    </span>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>

        {!sheet ? (
          <div className="palette-foot">
            <span>
              <kbd>↑</kbd> <kbd>↓</kbd> {t("pal.footSelect")}
            </span>
            <span>
              <kbd>↵</kbd> {t("pal.footOpen")}
            </span>
            <span>
              <kbd>⌘</kbd>
              <kbd>,</kbd> {t("pal.footSettings")}
            </span>
            <span className="palette-foot-end">
              <kbd>?</kbd> {t("pal.footAll")}
            </span>
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
