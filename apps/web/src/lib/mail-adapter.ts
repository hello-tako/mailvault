import type {
  Alias,
  ByocAliasCount,
  ByocDomainSummary,
  ByocMailboxAlias,
  ByocMailboxDomainStat,
  Domain,
  MessageCounters,
} from "@mailvault/shared";
import { MailStatus, SendingStatus } from "@mailvault/shared/constants";

/**
 * Normalized mailbox / alias / URL helpers shared across both Owner (self-hosted D1)
 * and BYOC (customer sovereign D1) modes so the rail, switcher bar, and command palette
 * speak one consistent model.
 */
export type MailMode = "owner" | "byoc";

export interface NormalizedAliasItem {
  /** Query param value: `alias.id` for Owner, lowercased `alias.address` for BYOC. */
  key: string;
  address: string;
  localPart: string;
  domainName: string;
  label: string | null;
  unread: number;
  status: string;
  fromName?: string | null;
  signatureHtml?: string | null;
}

export interface NormalizedMailboxItem {
  /** Query param value: `domain.id` for Owner, lowercased `domain` name for BYOC. */
  key: string;
  /** Canonical domain hostname (e.g. `tung.codes`). */
  name: string;
  /** Optional custom display label set by the owner. */
  displayLabel: string | null;
  /** Optional custom hex accent color (`#rrggbb`). */
  accentColor: string | null;
  unread: number;
  total: number;
  canSend: boolean;
  mailStatus: string;
  aliases: NormalizedAliasItem[];
}

export function extractDomainFromAddress(address: string | null | undefined): string {
  if (!address) return "";
  const at = address.lastIndexOf("@");
  return at >= 0 ? address.slice(at + 1).trim().toLowerCase() : "";
}

export function extractLocalPart(address: string | null | undefined): string {
  if (!address) return "";
  const at = address.lastIndexOf("@");
  return at >= 0 ? address.slice(0, at).trim() : address.trim();
}

/**
 * Normalize Owner D1 domains + counters + active aliases into the shared switcher shape.
 */
export function normalizeOwnerMailboxes(
  domains: Domain[],
  counters: MessageCounters | null,
  aliases: Alias[],
  activeDomainId?: string,
): NormalizedMailboxItem[] {
  const countMap = new Map<string, { unread: number; total: number }>();
  for (const m of counters?.mailboxes ?? []) {
    countMap.set(m.domainId, { unread: m.unread, total: m.total ?? 0 });
  }

  const aliasesByDomain = new Map<string, NormalizedAliasItem[]>();
  for (const a of aliases) {
    if (a.archived) continue;
    const list = aliasesByDomain.get(a.domainId) ?? [];
    list.push({
      key: a.id,
      address: a.address,
      localPart: a.localPart || extractLocalPart(a.address),
      domainName: a.domainName ?? extractDomainFromAddress(a.address),
      label: a.label ?? null,
      unread: a.unreadCount ?? 0,
      status: a.status,
      signatureHtml: a.signatureHtml ?? null,
    });
    aliasesByDomain.set(a.domainId, list);
  }

  return domains
    .filter((d) => d.mailStatus === MailStatus.Ready || d.id === activeDomainId)
    .map((d) => {
      const counts = countMap.get(d.id);
      const domainAliases = (aliasesByDomain.get(d.id) ?? []).sort(
        (a, b) => b.unread - a.unread || a.address.localeCompare(b.address),
      );
      return {
        key: d.id,
        name: d.name,
        displayLabel: d.displayLabel ?? null,
        accentColor: d.accentColor ?? null,
        unread: counts?.unread ?? 0,
        total: counts?.total ?? 0,
        canSend: d.sendingStatus === SendingStatus.Enabled,
        mailStatus: d.mailStatus,
        aliases: domainAliases,
      };
    })
    .sort((a, b) => b.unread - a.unread || b.total - a.total || a.name.localeCompare(b.name));
}

/**
 * Normalize BYOC sovereign mailbox stats + aliases + alias counts into the shared switcher shape.
 */
export function normalizeByocMailboxes(
  stats: ByocMailboxDomainStat[],
  aliases: ByocMailboxAlias[],
  aliasCounts: ByocAliasCount[],
  fallbackDomains: ByocDomainSummary[] = [],
  primaryDomain?: string | null,
): NormalizedMailboxItem[] {
  const unreadByAlias = new Map<string, number>();
  for (const ac of aliasCounts) {
    unreadByAlias.set(ac.address.trim().toLowerCase(), ac.unread);
  }

  const aliasesByDomain = new Map<string, NormalizedAliasItem[]>();
  for (const a of aliases) {
    const dom = extractDomainFromAddress(a.address);
    if (!dom) continue;
    const list = aliasesByDomain.get(dom) ?? [];
    list.push({
      key: a.address.trim().toLowerCase(),
      address: a.address,
      localPart: extractLocalPart(a.address),
      domainName: dom,
      label: a.label ?? null,
      unread: unreadByAlias.get(a.address.trim().toLowerCase()) ?? 0,
      status: a.status,
      fromName: a.fromName ?? null,
      signatureHtml: a.signatureHtml ?? null,
    });
    aliasesByDomain.set(dom, list);
  }

  const byName = new Map<string, NormalizedMailboxItem>();

  for (const s of stats) {
    const dom = s.domain.trim().toLowerCase();
    if (!dom) continue;
    byName.set(dom, {
      key: dom,
      name: dom,
      displayLabel: s.displayLabel ?? null,
      accentColor: s.accentColor ?? null,
      unread: s.unread ?? 0,
      total: s.total ?? 0,
      canSend: s.sendingStatus === "READY" || s.sendingStatus === "ACTIVE",
      mailStatus: s.mailStatus || "READY",
      aliases: [],
    });
  }

  for (const d of fallbackDomains) {
    const dom = d.name.trim().toLowerCase();
    if (!dom || byName.has(dom)) continue;
    byName.set(dom, {
      key: dom,
      name: dom,
      displayLabel: d.displayLabel ?? null,
      accentColor: d.accentColor ?? null,
      unread: 0,
      total: 0,
      canSend: d.sendingStatus === "READY" || d.sendingStatus === "ACTIVE",
      mailStatus: d.mailStatus || "READY",
      aliases: [],
    });
  }

  if (byName.size === 0 && primaryDomain) {
    const dom = primaryDomain.trim().toLowerCase();
    byName.set(dom, {
      key: dom,
      name: dom,
      displayLabel: null,
      accentColor: null,
      unread: 0,
      total: 0,
      canSend: false,
      mailStatus: "READY",
      aliases: [],
    });
  }

  for (const [dom, list] of aliasesByDomain.entries()) {
    const existing = byName.get(dom);
    const sorted = list.slice().sort((a, b) => b.unread - a.unread || a.address.localeCompare(b.address));
    if (existing) {
      existing.aliases = sorted;
    } else {
      byName.set(dom, {
        key: dom,
        name: dom,
        displayLabel: null,
        accentColor: null,
        unread: sorted.reduce((acc, item) => acc + item.unread, 0),
        total: 0,
        canSend: false,
        mailStatus: "READY",
        aliases: sorted,
      });
    }
  }

  return Array.from(byName.values()).sort(
    (a, b) => b.unread - a.unread || b.total - a.total || a.name.localeCompare(b.name),
  );
}

/**
 * Build an `/inbox?...` URL that updates `domain` / `alias` while preserving active folder/view.
 * Clears `open` whenever the scope changes so stale reader panes never linger across mailboxes.
 */
export function buildMailboxScopeHref(opts: {
  mode: MailMode;
  currentSearch: string;
  domain?: string | null;
  alias?: string | null;
}): string {
  const sp = new URLSearchParams(opts.currentSearch);
  sp.delete("open");

  if (opts.mode === "owner") {
    sp.delete("folder");
    if (opts.domain) {
      sp.set("domain", opts.domain);
    } else {
      sp.delete("domain");
    }
    if (opts.alias) {
      sp.set("alias", opts.alias);
    } else {
      sp.delete("alias");
    }
    if (sp.get("view") === "all") sp.delete("view");
  } else {
    sp.delete("view");
    if (opts.domain) {
      sp.set("domain", opts.domain.toLowerCase());
    } else {
      sp.delete("domain");
    }
    if (opts.alias) {
      sp.set("alias", opts.alias.toLowerCase());
    } else {
      sp.delete("alias");
    }
    if (sp.get("folder") === "inbox") sp.delete("folder");
  }

  const query = sp.toString();
  return query ? `/inbox?${query}` : "/inbox";
}

/**
 * Build an `/inbox?...` URL for switching folders while preserving `?domain=` and `?alias=`.
 */
export function buildFolderHref(mode: MailMode, currentSearch: string, folderKey: string): string {
  const current = new URLSearchParams(currentSearch);
  const next = new URLSearchParams();

  const domain = current.get("domain");
  const alias = current.get("alias");
  if (domain) next.set("domain", domain);
  if (alias) next.set("alias", alias);

  if (mode === "owner") {
    if (folderKey && folderKey !== "all") {
      next.set("view", folderKey);
    }
  } else {
    if (folderKey && folderKey !== "inbox") {
      next.set("folder", folderKey);
    }
  }

  const query = next.toString();
  return query ? `/inbox?${query}` : "/inbox";
}

/** Event fired by ByocMailbox after mutations so App.tsx refreshes rail counts smoothly. */
export const BYOC_RAIL_REFRESH_EVENT = "mailvault:byoc-rail-refresh";

export function notifyByocRailRefresh(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(BYOC_RAIL_REFRESH_EVENT));
  }
}
