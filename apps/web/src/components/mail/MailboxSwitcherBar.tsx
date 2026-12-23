import { useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceListItem } from "@mailvault/shared";
import { MQ_MOBILE } from "../../lib/breakpoints";
import { copyText } from "../../lib/clipboard";
import { t } from "../../lib/i18n";
import {
  buildMailboxScopeHref,
  type MailMode,
  type NormalizedAliasItem,
  type NormalizedMailboxItem,
} from "../../lib/mail-adapter";
import { useMediaQuery } from "../../lib/useMediaQuery";
import {
  IconCheck,
  IconChevronDown,
  IconClose,
  IconCopy,
  IconGlobe,
  IconInbox,
  IconPlus,
} from "../Icons";
import { BottomSheet, DomainBadge, Monogram } from "../ui";

/**
 * Always-visible 1-tap Active Mailbox Switcher Pill mounted inside the inbox header bar.
 *
 * On phones (`< 640px`) opens a thumb-friendly `BottomSheet`; on tablets & desktops opens
 * a crisp anchored popover. Lets users switch workspaces, jump to All Mailboxes or any
 * domain, filter by an alias, or copy an alias address in a single tap — even when the
 * desktop rail is collapsed or hidden on tablet/mobile.
 */
export function MailboxSwitcherBar({
  mode,
  mailboxes,
  totalUnread,
  currentDomainKey,
  currentAliasKey,
  currentSearch,
  addDomainHref,
  manageDomainsHref,
  workspaces,
  activeWorkspaceId,
  onSwitchWorkspace,
  onNavigate,
  onCopied,
  onCreateAlias,
}: {
  mode: MailMode;
  mailboxes: NormalizedMailboxItem[];
  totalUnread: number;
  currentDomainKey?: string;
  currentAliasKey?: string;
  currentSearch: string;
  addDomainHref: string;
  manageDomainsHref: string;
  workspaces?: WorkspaceListItem[];
  activeWorkspaceId?: string;
  onSwitchWorkspace?: (workspaceId: string) => Promise<void>;
  onNavigate: (href: string) => void;
  onCopied?: (address: string) => void;
  onCreateAlias?: (domainKey?: string) => void;
}) {
  const isMobile = useMediaQuery(MQ_MOBILE);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [copiedAddr, setCopiedAddr] = useState<string | null>(null);
  const [switchingWs, setSwitchingWs] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const normalizedDomain = currentDomainKey?.toLowerCase() ?? "";
  const normalizedAlias = currentAliasKey?.toLowerCase() ?? "";

  const activeMailbox = useMemo(() => {
    if (normalizedDomain) {
      return (
        mailboxes.find(
          (m) =>
            m.key.toLowerCase() === normalizedDomain || m.name.toLowerCase() === normalizedDomain,
        ) ?? null
      );
    }
    if (normalizedAlias) {
      return (
        mailboxes.find((m) =>
          m.aliases.some(
            (a) =>
              a.key.toLowerCase() === normalizedAlias || a.address.toLowerCase() === normalizedAlias,
          ),
        ) ?? null
      );
    }
    return null;
  }, [mailboxes, normalizedAlias, normalizedDomain]);

  const activeAlias = useMemo(() => {
    if (!normalizedAlias) return null;
    for (const m of mailboxes) {
      const hit = m.aliases.find(
        (a) =>
          a.key.toLowerCase() === normalizedAlias || a.address.toLowerCase() === normalizedAlias,
      );
      if (hit) return hit;
    }
    return null;
  }, [mailboxes, normalizedAlias]);

  const filteredMailboxes = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return mailboxes;
    return mailboxes.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        (m.displayLabel ?? "").toLowerCase().includes(q) ||
        m.aliases.some(
          (a) =>
            a.address.toLowerCase().includes(q) || (a.label ?? "").toLowerCase().includes(q),
        ),
    );
  }, [mailboxes, search]);

  useEffect(() => {
    const openFromTopbar = () => setOpen(true);
    window.addEventListener("mailvault:open-switcher", openFromTopbar);
    return () => window.removeEventListener("mailvault:open-switcher", openFromTopbar);
  }, []);

  useEffect(() => {
    if (!open || isMobile) return;
    const onDocDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [isMobile, open]);

  function selectAll() {
    setOpen(false);
    setSearch("");
    onNavigate(
      buildMailboxScopeHref({
        mode,
        currentSearch,
        domain: null,
        alias: null,
      }),
    );
  }

  function selectDomain(m: NormalizedMailboxItem) {
    setOpen(false);
    setSearch("");
    onNavigate(
      buildMailboxScopeHref({
        mode,
        currentSearch,
        domain: m.key,
        alias: null,
      }),
    );
  }

  function selectAlias(m: NormalizedMailboxItem, a: NormalizedAliasItem) {
    setOpen(false);
    setSearch("");
    onNavigate(
      buildMailboxScopeHref({
        mode,
        currentSearch,
        domain: m.key,
        alias: a.key,
      }),
    );
  }

  function clearAlias() {
    onNavigate(
      buildMailboxScopeHref({
        mode,
        currentSearch,
        domain: activeMailbox?.key ?? (currentDomainKey || null),
        alias: null,
      }),
    );
  }

  function handleCopy(address: string) {
    void copyText(address).then((ok) => {
      if (!ok) return;
      setCopiedAddr(address);
      onCopied?.(address);
      window.setTimeout(() => {
        setCopiedAddr((cur) => (cur === address ? null : cur));
      }, 1500);
    });
  }

  async function handleSwitchWorkspace(ws: WorkspaceListItem) {
    if (!onSwitchWorkspace || ws.active || ws.id === activeWorkspaceId) {
      setOpen(false);
      return;
    }
    setSwitchingWs(ws.id);
    try {
      await onSwitchWorkspace(ws.id);
      setOpen(false);
    } finally {
      setSwitchingWs(null);
    }
  }

  const activeCount = activeAlias?.unread ?? activeMailbox?.unread ?? totalUnread;
  const activeTitle = activeMailbox
    ? activeMailbox.displayLabel || activeMailbox.name
    : t("switcher.allMailboxes");
  const mobileAlias = isMobile && activeAlias;
  const activeScopeLabel = activeAlias?.address || currentAliasKey || activeTitle;
  const showWorkspaces = Boolean(workspaces && workspaces.length > 1 && onSwitchWorkspace);

  const listContent = (
    <div className="mbx-switch-body">
      {showWorkspaces && workspaces ? (
        <div className="mbx-switch-section">
          <div className="mbx-switch-heading">{t("switcher.workspaces")}</div>
          {workspaces.map((ws) => {
            const isCurrent = ws.active || ws.id === activeWorkspaceId;
            return (
              <button
                key={ws.id}
                type="button"
                className={`mbx-switch-item${isCurrent ? " is-active" : ""}`}
                disabled={switchingWs !== null}
                onClick={() => void handleSwitchWorkspace(ws)}
              >
                <Monogram name={ws.name} />
                <span className="mbx-switch-item-main">
                  <span className="mbx-switch-item-title">{ws.name}</span>
                  <span className="mbx-switch-item-sub">{ws.effectivePlan || ws.plan}</span>
                </span>
                {isCurrent ? <IconCheck size={14} className="mbx-switch-check" /> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {mailboxes.length > 0 ? (
        <div className="mbx-switch-search">
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("switcher.searchPlaceholder")}
            aria-label={t("switcher.searchPlaceholder")}
          />
        </div>
      ) : null}

      <div className="mbx-switch-section">
        <div className="mbx-switch-heading">{t("rail.mailboxes")}</div>
        <button
          type="button"
          className={`mbx-switch-item${!activeMailbox && !activeAlias ? " is-active" : ""}`}
          onClick={selectAll}
        >
          <span className="mbx-all-badge" aria-hidden="true">
            <IconInbox size={14} />
          </span>
          <span className="mbx-switch-item-main">
            <span className="mbx-switch-item-title">{t("switcher.allMailboxes")}</span>
          </span>
          {totalUnread > 0 ? <span className="mbx-count">{totalUnread}</span> : null}
          {!activeMailbox && !activeAlias ? (
            <IconCheck size={14} className="mbx-switch-check" />
          ) : null}
        </button>

        {filteredMailboxes.map((m) => {
          const isSelected = activeMailbox?.key === m.key && !activeAlias;
          const title = m.displayLabel && m.displayLabel !== m.name ? m.displayLabel : m.name;
          return (
            <button
              key={m.key}
              type="button"
              className={`mbx-switch-item${isSelected ? " is-active" : ""}`}
              onClick={() => selectDomain(m)}
            >
              <DomainBadge name={m.name} accentColor={m.accentColor} size="sm" />
              <span className="mbx-switch-item-main">
                <span className="mbx-switch-item-title">{title}</span>
                {m.displayLabel && m.displayLabel !== m.name ? (
                  <span className="mbx-switch-item-sub">{m.name}</span>
                ) : null}
              </span>
              {m.canSend ? (
                <span
                  className="mbx-send-dot"
                  title={t("rail.sendingReady")}
                  aria-hidden="true"
                />
              ) : null}
              {m.unread > 0 ? <span className="mbx-count">{m.unread}</span> : null}
              {isSelected ? <IconCheck size={14} className="mbx-switch-check" /> : null}
            </button>
          );
        })}

        {filteredMailboxes.length === 0 && search.trim() ? (
          <div className="mbx-empty-note">{t("switcher.noMatches")}</div>
        ) : null}
      </div>

      {activeMailbox && activeMailbox.aliases.length > 0 ? (
        <div className="mbx-switch-section">
          <div className="mbx-switch-heading">
            {t("switcher.aliases")} · {activeMailbox.name}
          </div>
          {activeMailbox.aliases.map((a) => {
            const isSelected =
              normalizedAlias === a.key.toLowerCase() ||
              normalizedAlias === a.address.toLowerCase();
            const isCopied = copiedAddr === a.address;
            return (
              <div
                key={a.key}
                className={`mbx-switch-alias-row${isSelected ? " is-active" : ""}`}
              >
                <button
                  type="button"
                  className="mbx-switch-alias-btn"
                  onClick={() => selectAlias(activeMailbox, a)}
                >
                  <span className="mbx-switch-alias-addr">{a.address}</span>
                  {a.label ? <span className="mbx-alias-tag">{a.label}</span> : null}
                  {a.unread > 0 ? <span className="mbx-count">{a.unread}</span> : null}
                  {isSelected ? <IconCheck size={14} className="mbx-switch-check" /> : null}
                </button>
                <button
                  type="button"
                  className={`mbx-alias-copy${isCopied ? " is-copied" : ""}`}
                  aria-label={
                    isCopied
                      ? t("common.copied")
                      : `${t("common.copyAddress")}: ${a.address}`
                  }
                  title={a.address}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleCopy(a.address);
                  }}
                >
                  {isCopied ? <IconCheck size={13} /> : <IconCopy size={13} />}
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      <div className="mbx-switch-footer">
        {onCreateAlias ? (
          <button
            type="button"
            className="mbx-switch-foot-btn primary"
            onClick={() => {
              const key = activeAlias
                ? activeAlias.domainName
                : (activeMailbox?.name ?? currentDomainKey);
              setOpen(false);
              onCreateAlias(key);
            }}
          >
            <IconPlus size={14} />
            <span>{t("dash.newAlias")}</span>
          </button>
        ) : null}
        <button
          type="button"
          className="mbx-switch-foot-btn"
          onClick={() => {
            setOpen(false);
            onNavigate(addDomainHref);
          }}
        >
          <IconPlus size={14} />
          <span>{t("switcher.addDomain")}</span>
        </button>
        <button
          type="button"
          className="mbx-switch-foot-btn"
          onClick={() => {
            setOpen(false);
            onNavigate(manageDomainsHref);
          }}
        >
          <IconGlobe size={14} />
          <span>{t("switcher.manageDomains")}</span>
        </button>
      </div>
      <div className="mbx-switch-hint-row" aria-hidden="true">
        <span><kbd>↑</kbd><kbd>↓</kbd> {t("pal.move")}</span>
        <span><kbd>↵</kbd> {t("pal.open")}</span>
        <span><kbd>⌘K</kbd> {t("pal.title")}</span>
      </div>
    </div>
  );

  return (
    <div className="mbx-switch-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`mbx-switch-pill${open ? " is-open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${t("switcher.mailboxLabel")}: ${activeScopeLabel}`}
        onClick={() => setOpen((v) => !v)}
      >
        {mobileAlias ? (
          <span className="mbx-switch-label" title={activeAlias.address}>
            <span>{activeAlias.localPart}</span>
            <span className="mbx-switch-domain">@{activeAlias.domainName}</span>
          </span>
        ) : (
          <>
            {activeMailbox ? (
              <DomainBadge name={activeMailbox.name} accentColor={activeMailbox.accentColor} size="sm" />
            ) : (
              <span className="mbx-all-badge" aria-hidden="true">
                <IconInbox size={13} />
              </span>
            )}
            <span className="mbx-switch-label">{activeTitle}</span>
            {activeCount > 0 ? <span className="mbx-switch-badge">{activeCount}</span> : null}
          </>
        )}
        <IconChevronDown size={13} className="mbx-switch-caret" />
      </button>

      {activeAlias || currentAliasKey ? (
        <button
          type="button"
          className="mbx-alias-chip"
          aria-label={t("switcher.clearAlias", { domain: activeScopeLabel })}
          title={activeAlias?.address || currentAliasKey}
          onClick={clearAlias}
        >
          {!isMobile && (
            <span className="mbx-alias-chip-text">
              {activeAlias ? `${activeAlias.localPart}@` : currentAliasKey}
            </span>
          )}
          <IconClose size={isMobile ? 16 : 11} />
        </button>
      ) : null}

      {open && !isMobile ? (
        <div className="mbx-switch-pop" role="dialog" aria-label={t("switcher.mailboxLabel")}>
          {listContent}
        </div>
      ) : null}

      <BottomSheet
        open={open && isMobile}
        title={t("switcher.mailboxLabel")}
        subtitle={activeScopeLabel}
        onClose={() => setOpen(false)}
      >
        {listContent}
      </BottomSheet>
    </div>
  );
}
