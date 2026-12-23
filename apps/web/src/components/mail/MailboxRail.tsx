import { useEffect, useMemo, useRef, useState } from "react";
import type { SaasSessionView, WorkspaceListItem } from "@mailvault/shared";
import { api } from "../../lib/api";
import { MQ_MOBILE } from "../../lib/breakpoints";
import { copyText } from "../../lib/clipboard";
import { t } from "../../lib/i18n";
import {
  buildMailboxScopeHref,
  type MailMode,
  type NormalizedAliasItem,
  type NormalizedMailboxItem,
} from "../../lib/mail-adapter";
import { Link } from "../../lib/router";
import { useMediaQuery } from "../../lib/useMediaQuery";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconAlias,
  IconGlobe,
  IconInbox,
  IconPlus,
  IconSliders,
  IconSwitch,
  IconUsers,
} from "../Icons";
import { BottomSheet, DomainBadge, Monogram } from "../ui";

/**
 * Workspace switcher anchored at the top of the left rail.
 * Supports switching across `session.workspaces` via `POST /api/saas/workspaces/:id/switch`
 * plus direct shortcuts to Admin Console and Onboarding / Add domain.
 */
export function WorkspaceSwitcher({
  session,
  collapsed,
  isByoc,
  onSwitchWorkspace,
  onNavigate,
}: {
  session: SaasSessionView | null;
  collapsed?: boolean;
  isByoc?: boolean;
  onSwitchWorkspace: (workspaceId: string) => Promise<void>;
  onNavigate: (href: string) => void;
}) {
  const isMobile = useMediaQuery(MQ_MOBILE);
  const [open, setOpen] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const activeWs = session?.workspace ?? null;
  const wsName = activeWs?.name || t("console.workspaceDefault");
  const wsPlan = activeWs?.effectivePlan ?? activeWs?.plan ?? "FREE";
  const workspaces: WorkspaceListItem[] = useMemo(() => {
    if (session?.workspaces && session.workspaces.length > 0) return session.workspaces;
    if (!activeWs) return [];
    return [
      {
        id: activeWs.id,
        slug: activeWs.slug,
        name: activeWs.name,
        plan: activeWs.plan,
        effectivePlan: activeWs.effectivePlan ?? activeWs.plan,
        role: activeWs.role,
        mode: activeWs.mode,
        domainsCount: session?.byoc?.domains?.length ?? 0,
        active: true,
      },
    ];
  }, [activeWs, session?.byoc?.domains?.length, session?.workspaces]);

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

  if (!session?.authenticated) return null;

  async function pickWorkspace(ws: WorkspaceListItem) {
    if (ws.active || ws.id === activeWs?.id) {
      setOpen(false);
      return;
    }
    setSwitchingId(ws.id);
    setSwitchError(null);
    try {
      await onSwitchWorkspace(ws.id);
      setOpen(false);
    } catch (err) {
      setSwitchError(err instanceof Error ? err.message : t("common.error"));
    } finally {
      setSwitchingId(null);
    }
  }

  const addDomainHref = isByoc ? "/onboarding?step=2&addDomain=1" : "/console/domains";

  const panelBody = (
    <div className="ws-pop-body">
      <div className="ws-pop-heading">{t("switcher.workspaces")}</div>
      {switchError ? <div className="ws-pop-err">{switchError}</div> : null}
      <div className="ws-pop-list" role="menu" aria-label={t("workspace.switchLabel")}>
        {workspaces.map((ws) => {
          const isCurrent = ws.active || ws.id === activeWs?.id;
          const busy = switchingId === ws.id;
          return (
            <button
              key={ws.id}
              type="button"
              role="menuitem"
              className={`ws-pop-item${isCurrent ? " is-active" : ""}`}
              disabled={switchingId !== null}
              onClick={() => void pickWorkspace(ws)}
            >
              <Monogram name={ws.name} />
              <span className="ws-pop-item-meta">
                <span className="ws-pop-item-name">{ws.name}</span>
                <span className="ws-pop-item-sub">
                  {busy
                    ? t("workspace.switching")
                    : `${ws.effectivePlan || ws.plan} · ${t(
                        ws.domainsCount === 1 ? "console.domainsCount" : "console.domainsCountPlural",
                        { n: ws.domainsCount },
                      )}`}
                </span>
              </span>
              {isCurrent ? <IconCheck size={14} className="ws-pop-check" /> : null}
            </button>
          );
        })}
      </div>
      <div className="ws-pop-footer">
        <button
          type="button"
          className="ws-pop-action"
          onClick={() => {
            setOpen(false);
            onNavigate("/console");
          }}
        >
          <IconSliders size={14} />
          <span>{t("console.title")}</span>
        </button>
        <button
          type="button"
          className="ws-pop-action"
          onClick={() => {
            setOpen(false);
            onNavigate(addDomainHref);
          }}
        >
          <IconPlus size={14} />
          <span>{t("switcher.addDomain")}</span>
        </button>
      </div>
    </div>
  );

  return (
    <div className="ws-switcher" ref={wrapRef}>
      <button
        type="button"
        className={`ws-trigger${open ? " is-open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("workspace.switchLabel")}
        title={`${wsName} (${wsPlan})`}
        onClick={() => {
          setSwitchError(null);
          setOpen((v) => !v);
        }}
      >
        <Monogram name={wsName} />
        {!collapsed ? (
          <>
            <span className="ws-trigger-meta">
              <span className="ws-trigger-name">{wsName}</span>
              <span className="ws-trigger-plan">{wsPlan}</span>
            </span>
            <IconSwitch size={13} className="ws-trigger-caret" />
          </>
        ) : null}
      </button>

      {open && !isMobile ? <div className="ws-pop">{panelBody}</div> : null}

      <BottomSheet
        open={open && isMobile}
        title={t("workspace.switchLabel")}
        subtitle={wsName}
        onClose={() => setOpen(false)}
      >
        {panelBody}
      </BottomSheet>
    </div>
  );
}

/**
 * First-class color-coded Mailbox + Expandable Alias Switcher rendered inside `.gmail-rail`
 * for BOTH Owner and BYOC modes.
 *
 * Scales smoothly from 1 to 250+ domains (auto-enables quick filter when > 5 domains) and
 * collapses gracefully into clickable colored `DomainBadge` monograms in the 68px mini-rail.
 */
export function MailboxRail({
  mode,
  mailboxes,
  totalUnread,
  currentDomainKey,
  currentAliasKey,
  currentSearch,
  collapsed,
  addDomainHref,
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
  collapsed?: boolean;
  addDomainHref: string;
  onNavigate: (href: string) => void;
  onCopied?: (address: string) => void;
  onCreateAlias?: (domainId?: string) => void;
}) {
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [copiedAddr, setCopiedAddr] = useState<string | null>(null);

  const normalizedDomain = currentDomainKey?.toLowerCase() ?? "";
  const normalizedAlias = currentAliasKey?.toLowerCase() ?? "";

  // Auto-expand the domain that owns the currently filtered alias so context is always visible.
  useEffect(() => {
    if (!normalizedAlias) return;
    const owner = mailboxes.find((m) =>
      m.aliases.some((a) => a.key.toLowerCase() === normalizedAlias),
    );
    if (owner) {
      setExpanded((prev) => (prev[owner.key] ? prev : { ...prev, [owner.key]: true }));
    }
  }, [mailboxes, normalizedAlias]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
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
  }, [filter, mailboxes]);

  function selectAll() {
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
    onNavigate(
      buildMailboxScopeHref({
        mode,
        currentSearch,
        domain: m.key,
        alias: a.key,
      }),
    );
  }

  function copyAlias(address: string) {
    void copyText(address).then((ok) => {
      if (!ok) return;
      setCopiedAddr(address);
      onCopied?.(address);
      window.setTimeout(() => {
        setCopiedAddr((cur) => (cur === address ? null : cur));
      }, 1500);
    });
  }

  function toggleDomainExpand(key: string) {
    setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  const allActive = !normalizedDomain && !normalizedAlias;

  return (
    <div className="rail-mailboxes" aria-label={t("rail.mailboxes")}>
      <div className="rail-section-label">{t("rail.mailboxes")}</div>

      {mailboxes.length > 5 && !collapsed ? (
        <div className="mbx-filter-wrap">
          <input
            type="search"
            className="mbx-filter-input"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t("switcher.searchPlaceholder")}
            aria-label={t("switcher.searchPlaceholder")}
          />
        </div>
      ) : null}

      <button
        type="button"
        className={`mbx-btn mbx-all-btn${allActive ? " active" : ""}`}
        aria-current={allActive ? "page" : undefined}
        title={t("inbox.allMailboxes")}
        onClick={selectAll}
      >
        <span className="mbx-all-badge" aria-hidden="true">
          <IconInbox size={14} />
        </span>
        <span className="mbx-name">{t("inbox.allMailboxes")}</span>
        {totalUnread > 0 ? <span className="mbx-count">{totalUnread}</span> : null}
      </button>

      {filtered.map((m) => {
        const isDomainSelected =
          normalizedDomain === m.key.toLowerCase() || normalizedDomain === m.name.toLowerCase();
        const isDomainActive = isDomainSelected && !normalizedAlias;
        const isExpanded = Boolean(expanded[m.key]);
        const primaryTitle = m.displayLabel && m.displayLabel !== m.name ? m.displayLabel : m.name;
        const hasAliasList = m.aliases.length > 0;

        return (
          <div key={m.key} className="mbx-group">
            <div className={`mbx-row${isDomainActive ? " is-active" : ""}`}>
              <button
                type="button"
                className={`mbx-btn${isDomainActive ? " active" : ""}`}
                aria-current={isDomainActive ? "page" : undefined}
                title={
                  m.displayLabel && m.displayLabel !== m.name
                    ? `${m.displayLabel} (${m.name})`
                    : m.name
                }
                onClick={() => selectDomain(m)}
              >
                <span className="rail-icon-wrap">
                  <DomainBadge name={m.name} accentColor={m.accentColor} size="sm" />
                  {m.unread > 0 ? <span className="rail-unread-dot" aria-hidden="true" /> : null}
                </span>
                <span className="mbx-label-wrap">
                  <span className="mbx-name">{primaryTitle}</span>
                  {m.displayLabel && m.displayLabel !== m.name ? (
                    <span className="mbx-subname">{m.name}</span>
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
              </button>

              {hasAliasList && !collapsed ? (
                <button
                  type="button"
                  className="mbx-expand-btn"
                  aria-expanded={isExpanded}
                  aria-label={t("rail.toggleAliases")}
                  onClick={() => toggleDomainExpand(m.key)}
                >
                  {isExpanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                </button>
              ) : null}
            </div>

            {hasAliasList && isExpanded && !collapsed ? (
              <div className="mbx-alias-list">
                {m.aliases.map((a) => {
                  const isAliasActive =
                    normalizedAlias === a.key.toLowerCase() ||
                    normalizedAlias === a.address.toLowerCase();
                  const isCopied = copiedAddr === a.address;
                  return (
                    <div key={a.key} className={`mbx-alias-row${isAliasActive ? " is-active" : ""}`}>
                      <button
                        type="button"
                        className={`mbx-alias-btn${isAliasActive ? " active" : ""}`}
                        aria-current={isAliasActive ? "page" : undefined}
                        title={a.address}
                        onClick={() => selectAlias(m, a)}
                      >
                        <span className="mbx-alias-local">
                          {a.localPart}
                          <span className="mbx-alias-at">@</span>
                        </span>
                        {a.label ? <span className="mbx-alias-tag">{a.label}</span> : null}
                        {a.unread > 0 ? <span className="mbx-count">{a.unread}</span> : null}
                      </button>
                      <button
                        type="button"
                        className={`mbx-alias-copy${isCopied ? " is-copied" : ""}`}
                        aria-label={isCopied ? t("common.copied") : t("common.copy")}
                        title={a.address}
                        onClick={(e) => {
                          e.stopPropagation();
                          copyAlias(a.address);
                        }}
                      >
                        {isCopied ? <IconCheck size={12} /> : <IconCopy size={12} />}
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}

      {filtered.length === 0 && filter.trim() ? (
        <div className="mbx-empty-note">{t("switcher.noMatches")}</div>
      ) : null}

      {onCreateAlias ? (
        <button
          type="button"
          className="mbx-add-link"
          title={t("aliases.createTitle")}
          onClick={() => onCreateAlias(normalizedDomain || undefined)}
        >
          <IconPlus size={14} />
          <span className="mbx-add-label">{t("dash.newAlias")}</span>
        </button>
      ) : null}

      <Link className="mbx-add-link" to={addDomainHref} title={t("switcher.addDomain")}>
        <IconPlus size={14} />
        <span className="mbx-add-label">{t("switcher.addDomain")}</span>
      </Link>

      {!collapsed ? (
        <div className="mbx-quick-links" aria-label={t("console.opsGroup")}>
          <Link className="mbx-quick-link" to="/console/aliases" title={t("nav.aliases")}>
            <IconAlias size={15} />
            <span className="mbx-add-label">{t("nav.aliases")}</span>
          </Link>
          <Link className="mbx-quick-link" to={addDomainHref} title={t("nav.domains")}>
            <IconGlobe size={15} />
            <span className="mbx-add-label">{t("nav.domains")}</span>
          </Link>
          <Link className="mbx-quick-link" to="/console/contacts" title={t("nav.contacts")}>
            <IconUsers size={15} />
            <span className="mbx-add-label">{t("nav.contacts")}</span>
          </Link>
        </div>
      ) : null}
    </div>
  );
}

export async function switchWorkspaceSession(workspaceId: string): Promise<SaasSessionView> {
  return api.switchWorkspace(workspaceId);
}
