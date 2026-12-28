import type { SaasSessionView } from "@mailvault/shared";
import { t } from "../../lib/i18n";

/**
 * The one map of Settings. Every page a user calls "settings" — personal preferences and
 * everything the old Admin Console held — is listed here once, in the section it belongs
 * to. The section nav, the settings search, the ⌘K palette and the redirects from the old
 * `/console/*` addresses all read this table, so a page can never be reachable from one of
 * them and missing from another.
 */

export type SettingsSectionId = "personal" | "mail" | "aisec" | "workspace" | "ops";

export type SettingsPageId =
  | "account"
  | "appearance"
  | "notifications"
  | "compose"
  | "addresses"
  | "move"
  | "domains"
  | "rules"
  | "contacts"
  | "ai"
  | "protocols"
  | "agents"
  | "overview"
  | "members"
  | "billing"
  | "infra"
  | "ops";

export interface SettingsPageDef {
  id: SettingsPageId;
  section: SettingsSectionId;
  /** i18n key of the page name; `${label}Desc` is its lede and `stg.kw.${id}` its search words. */
  label: string;
  /** Who sees the page. Customers of the hosted control plane have no owner mailbox. */
  visible: (ctx: SettingsContext) => boolean;
}

export interface SettingsContext {
  controlPlaneOnly: boolean;
  isOperator: boolean;
}

export const SETTINGS_SECTIONS: Array<{ id: SettingsSectionId; label: string }> = [
  { id: "personal", label: "stg.sec.personal" },
  { id: "mail", label: "stg.sec.mail" },
  { id: "aisec", label: "stg.sec.aisec" },
  { id: "workspace", label: "stg.sec.workspace" },
  { id: "ops", label: "stg.sec.ops" },
];

const always = () => true;
const ownerMailbox = (c: SettingsContext) => !c.controlPlaneOnly;

export const SETTINGS_PAGES: SettingsPageDef[] = [
  { id: "account", section: "personal", label: "stg.account", visible: always },
  { id: "appearance", section: "personal", label: "stg.appearance", visible: always },
  { id: "notifications", section: "personal", label: "stg.notifications", visible: ownerMailbox },
  { id: "compose", section: "personal", label: "stg.compose", visible: ownerMailbox },
  { id: "addresses", section: "mail", label: "stg.addresses", visible: ownerMailbox },
  { id: "move", section: "mail", label: "stg.move", visible: ownerMailbox },
  { id: "domains", section: "mail", label: "stg.domains", visible: always },
  { id: "rules", section: "mail", label: "stg.rules", visible: ownerMailbox },
  { id: "contacts", section: "mail", label: "stg.contacts", visible: ownerMailbox },
  { id: "ai", section: "aisec", label: "stg.ai", visible: always },
  { id: "protocols", section: "aisec", label: "stg.protocols", visible: ownerMailbox },
  { id: "agents", section: "aisec", label: "stg.agents", visible: ownerMailbox },
  { id: "overview", section: "workspace", label: "stg.overview", visible: always },
  { id: "members", section: "workspace", label: "stg.members", visible: always },
  { id: "billing", section: "workspace", label: "stg.billing", visible: always },
  { id: "infra", section: "workspace", label: "stg.infra", visible: always },
  // Platform telemetry and fleet releases: the operator (data-plane owner) only.
  { id: "ops", section: "ops", label: "stg.ops", visible: (c) => c.isOperator && !c.controlPlaneOnly },
];

export function settingsContext(session: SaasSessionView | null | undefined): SettingsContext {
  return {
    controlPlaneOnly: Boolean(session?.controlPlaneOnly),
    isOperator: Boolean(session?.isOperator),
  };
}

export function visibleSettingsPages(ctx: SettingsContext): SettingsPageDef[] {
  return SETTINGS_PAGES.filter((p) => p.visible(ctx));
}

export function settingsHref(id: SettingsPageId): string {
  return `/settings/${id}`;
}

export function isSettingsPageId(raw: string | undefined | null): raw is SettingsPageId {
  return SETTINGS_PAGES.some((p) => p.id === raw);
}

/** What a page is found by: its name, its lede and its keywords, in the current language. */
export function settingsSearchText(page: SettingsPageDef): string {
  return `${t(page.label)} ${t(`${page.label}Desc`)} ${t(`stg.kw.${page.id}`)}`.toLowerCase();
}

export function filterSettingsPages(pages: SettingsPageDef[], query: string): SettingsPageDef[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return pages;
  return pages.filter((p) => {
    const hay = settingsSearchText(p);
    return words.every((w) => hay.includes(w));
  });
}

/**
 * Where an address from before the merge lands now. Bookmarks, e-mailed links and the
 * Stripe return URL all still point at `/console/*`, `/settings`, `/domains`, `/aliases`…
 * Returns the new path (query preserved by the caller) or null when the path is not old.
 */
export function legacySettingsTarget(path: string, query: URLSearchParams): string | null {
  const map: Record<string, SettingsPageId> = {
    "/settings": "appearance",
    "/console": "overview",
    "/console/overview": "overview",
    "/console/byoc": "infra",
    "/console/billing": "billing",
    "/billing": "billing",
    "/upgrade": "billing",
    "/console/team": "members",
    "/console/ai": "ai",
    "/console/security": "account",
    "/console/domains": "domains",
    "/domains": "domains",
    "/console/aliases": "addresses",
    "/aliases": "addresses",
    "/console/contacts": "contacts",
    "/contacts": "contacts",
  };
  if (path === "/cloud") {
    const tab = query.get("tab");
    if (tab === "pricing") return settingsHref("billing");
    if (tab === "team") return settingsHref("members");
    if (tab === "fleet") return settingsHref("infra");
    return settingsHref("infra");
  }
  const aliasMatch = /^\/(?:console\/)?aliases\/([^/]+)$/.exec(path);
  if (aliasMatch) return `/settings/addresses/${aliasMatch[1]}`;
  const id = map[path];
  return id ? settingsHref(id) : null;
}
