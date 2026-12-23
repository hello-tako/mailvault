import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type {
  Alias,
  ByocMailboxAlias,
  ByocMailboxDomainStat,
  ByocMailboxMessage,
  Domain,
  MessageSummary,
} from "@mailvault/shared";
import { api } from "../lib/api";
import { relativeTime, senderName } from "../lib/format";
import { lang, setLang, t, type Lang } from "../lib/i18n";
import { extractDomainFromAddress, type NormalizedMailboxItem } from "../lib/mail-adapter";
import { navigate } from "../lib/router";
import { setTheme, theme, themeName } from "../lib/theme";
import {
  IconAlias,
  IconArchive,
  IconCompose,
  IconGauge,
  IconGlobe,
  IconInbox,
  IconPlus,
  IconSearch,
  IconSent,
  IconShieldAlert,
  IconSliders,
  IconStar,
  IconTrash,
} from "./Icons";
import { DomainBadge } from "./ui";

/**
 * One keyboard-driven surface for jumping anywhere in BOTH Owner and BYOC workspaces.
 *
 * On empty query, Mailboxes & Domains appear right at the top for 1-keystroke mailbox
 * switching, followed by quick actions (Compose, Theme, Language, Admin Console) and folders.
 * When typing, server-side search queries messages, aliases, and domains in the active mode.
 */

interface Item {
  id: string;
  group: string;
  label: string;
  sub?: string;
  icon?: ReactNode;
  run: () => void;
}

export function CommandPalette({
  onClose,
  controlPlaneOnly = false,
  ownerDomains = [],
  byocDomains = [],
  byocAliases = [],
  onCompose,
}: {
  onClose: () => void;
  controlPlaneOnly?: boolean;
  ownerDomains?: NormalizedMailboxItem[];
  byocDomains?: ByocMailboxDomainStat[];
  byocAliases?: ByocMailboxAlias[];
  onCompose?: () => void;
}) {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<MessageSummary[]>([]);
  const [aliases, setAliases] = useState<Alias[]>([]);
  const [domains, setDomains] = useState<Domain[]>([]);
  const [byocMessages, setByocMessages] = useState<ByocMailboxMessage[]>([]);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
    const onWinKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onWinKey);
    return () => window.removeEventListener("keydown", onWinKey);
  }, [onClose]);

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

    const mailboxItems: Item[] = [
      {
        id: "mbx-all",
        group: t("palette.mailboxes"),
        label: t("switcher.allMailboxes"),
        sub: t("pal.openMailbox"),
        icon: <IconInbox size={16} />,
        run: () => navigate("/inbox"),
      },
      ...(controlPlaneOnly
        ? byocDomains.map((d) => ({
            id: `mbx-byoc-${d.domain}`,
            group: t("palette.mailboxes"),
            label:
              d.displayLabel && d.displayLabel !== d.domain
                ? `${d.displayLabel} (${d.domain})`
                : d.domain,
            sub: d.unread > 0 ? `${d.unread} · ${t("pal.openMailbox")}` : t("pal.openMailbox"),
            icon: <DomainBadge name={d.domain} accentColor={d.accentColor} size="sm" />,
            run: () => navigate(`/inbox?domain=${encodeURIComponent(d.domain.toLowerCase())}`),
          }))
        : ownerDomains.map((m) => ({
            id: `mbx-owner-${m.key}`,
            group: t("palette.mailboxes"),
            label:
              m.displayLabel && m.displayLabel !== m.name
                ? `${m.displayLabel} (${m.name})`
                : m.name,
            sub: m.unread > 0 ? `${m.unread} · ${t("pal.openMailbox")}` : t("pal.openMailbox"),
            icon: <DomainBadge name={m.name} accentColor={m.accentColor} size="sm" />,
            run: () => navigate(`/inbox?domain=${encodeURIComponent(m.key)}`),
          }))),
    ];

    const actionItems: Item[] = [
      ...(onCompose
        ? [
            {
              id: "compose",
              group: t("pal.group.actions"),
              label: t("palette.compose"),
              icon: <IconCompose size={16} />,
              run: onCompose,
            },
          ]
        : []),
      ...(!controlPlaneOnly
        ? [
            {
              id: "new-alias",
              group: t("pal.group.actions"),
              label: t("aliases.createTitle"),
              icon: <IconAlias size={16} />,
              run: () => window.dispatchEvent(new CustomEvent("mailvault:open-create-alias")),
            },
            {
              id: "sync",
              group: t("pal.group.actions"),
              label: t("dom.sync"),
              sub: t("pal.sub.readonly"),
              icon: <IconGlobe size={16} />,
              run: () => navigate("/domains?run=sync"),
            },
            {
              id: "verify",
              group: t("pal.group.actions"),
              label: t("dom.verify"),
              sub: t("dom.verifyTitle"),
              icon: <IconGauge size={16} />,
              run: () => navigate("/domains?run=verify"),
            },
          ]
        : [
            {
              id: "add-domain",
              group: t("pal.group.actions"),
              label: t("switcher.addDomain"),
              icon: <IconPlus size={16} />,
              run: () => navigate("/onboarding?step=2&addDomain=1"),
            },
          ]),
      {
        id: "theme",
        group: t("pal.group.actions"),
        label: t("pal.switchTo", { name: themeName(other) }),
        icon: <IconGauge size={16} />,
        run: () => setTheme(other),
      },
      {
        id: "lang",
        group: t("pal.group.actions"),
        label: t("pal.switchTo", { name: otherLang === "vi" ? "Tiếng Việt" : "English" }),
        icon: <IconSliders size={16} />,
        run: () => setLang(otherLang),
      },
    ];

    const goItems: Item[] = controlPlaneOnly
      ? [
          { id: "go-inbox", group: t("pal.group.go"), label: t("nav.inbox"), icon: <IconInbox size={16} />, run: () => navigate("/inbox") },
          { id: "go-starred", group: t("pal.group.go"), label: t("inbox.starredTab"), icon: <IconStar size={16} />, run: () => navigate("/inbox?folder=starred") },
          { id: "go-sent", group: t("pal.group.go"), label: t("inbox.sentTab"), icon: <IconSent size={16} />, run: () => navigate("/inbox?folder=sent") },
          { id: "go-archived", group: t("pal.group.go"), label: t("inbox.filed"), icon: <IconArchive size={16} />, run: () => navigate("/inbox?folder=archived") },
          { id: "go-spam", group: t("pal.group.go"), label: t("inbox.spamTab"), icon: <IconShieldAlert size={16} />, run: () => navigate("/inbox?folder=spam") },
          { id: "go-trash", group: t("pal.group.go"), label: t("inbox.trashTab"), icon: <IconTrash size={16} />, run: () => navigate("/inbox?folder=trash") },
          { id: "go-dash", group: t("pal.group.go"), label: t("console.title"), icon: <IconGauge size={16} />, run: () => navigate("/console/byoc") },
          { id: "go-prefs", group: t("pal.group.go"), label: t("console.navPreferences"), icon: <IconSliders size={16} />, run: () => navigate("/console/preferences") },
        ]
      : [
          { id: "go-inbox", group: t("pal.group.go"), label: t("nav.inbox"), icon: <IconInbox size={16} />, run: () => navigate("/inbox") },
          { id: "go-aliases", group: t("pal.group.go"), label: t("nav.aliases"), icon: <IconAlias size={16} />, run: () => navigate("/aliases") },
          { id: "go-domains", group: t("pal.group.go"), label: t("nav.domains"), icon: <IconGlobe size={16} />, run: () => navigate("/domains") },
          { id: "go-dash", group: t("pal.group.go"), label: t("console.title"), icon: <IconGauge size={16} />, run: () => navigate("/console") },
          { id: "go-prefs", group: t("pal.group.go"), label: t("console.navPreferences"), icon: <IconSliders size={16} />, run: () => navigate("/console/preferences") },
        ];

    const cmds = [...mailboxItems, ...actionItems, ...goItems];
    if (!query) {
      return cmds;
    }

    const needle = query.toLowerCase();
    const matchingCmds = cmds.filter(
      (c) => c.label.toLowerCase().includes(needle) || (c.sub ?? "").toLowerCase().includes(needle),
    );

    if (controlPlaneOnly) {
      const foundByoc: Item[] = [
        ...byocMessages.map((m) => ({
          id: `bm-${m.id}`,
          group: t("pal.group.mail"),
          label: m.subject || t("inbox.noSubject"),
          sub: `${m.senderName || m.sender} — ${relativeTime(m.receivedAt)}`,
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
              group: t("pal.group.aliases"),
              label: a.label || a.address,
              sub: a.label ? a.address : undefined,
              icon: <IconAlias size={16} />,
              run: () => navigate(href),
            };
          }),
      ];
      return [...foundByoc, ...matchingCmds];
    }

    const found: Item[] = [
      ...messages.map((m) => ({
        id: `m-${m.id}`,
        group: t("pal.group.mail"),
        label: m.subject || t("inbox.noSubject"),
        sub: `${senderName(m.headerFrom, m.envelopeFrom)} — ${relativeTime(m.receivedAt)}`,
        run: () => navigate(`/messages/${m.id}`),
      })),
      ...aliases.map((a) => ({
        id: `a-${a.id}`,
        group: t("pal.group.aliases"),
        label: a.label || a.address,
        sub: a.label ? a.address : undefined,
        icon: <IconAlias size={16} />,
        run: () => navigate(`/aliases/${a.id}`),
      })),
      ...domains.map((d) => ({
        id: `d-${d.id}`,
        group: t("pal.group.domains"),
        label: d.name,
        sub: t("pal.openMailbox"),
        icon: <DomainBadge name={d.name} accentColor={d.accentColor} size="sm" />,
        run: () => navigate(`/inbox?domain=${encodeURIComponent(d.id)}`),
      })),
    ];
    return [...found, ...matchingCmds];
  }, [
    aliases,
    byocAliases,
    byocDomains,
    byocMessages,
    controlPlaneOnly,
    domains,
    messages,
    onCompose,
    ownerDomains,
    query,
  ]);

  useEffect(() => setActive(0), [items.length, query]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>("[data-active='true']")
      ?.scrollIntoView({ block: "nearest" });
  }, [active, items.length]);

  function choose(item: Item) {
    onClose();
    item.run();
  }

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
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div
        className="palette"
        role="dialog"
        aria-modal="true"
        aria-label={t("pal.title")}
        onMouseDown={(e) => e.stopPropagation()}
      >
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
            placeholder={t("pal.placeholder")}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onKeyDown}
          />
          {busy ? <span className="spinner" /> : null}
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
                  onMouseEnter={() => setActive(i)}
                  onClick={() => choose(item)}
                >
                  {item.icon ? <span className="palette-opt-icon">{item.icon}</span> : null}
                  <span className="palette-opt-label">{item.label}</span>
                  {item.sub ? <span className="palette-opt-sub">{item.sub}</span> : null}
                </div>
              </div>
            );
          })}
        </div>

        <div className="palette-foot">
          <span>{t("pal.hint")}</span>
          {query ? <span className="num">{items.length}</span> : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}
