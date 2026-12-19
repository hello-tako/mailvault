/**
 * Deterministic 10-hue domain and sender identity helpers.
 * Uses 32-bit FNV-1a hashing so every domain or contact consistently maps
 * to the same accessible Vault Atelier hue token (`mbx-c0`..`mbx-c9`).
 */

export const DOMAIN_PALETTE_HEX = [
  "#059669", // 0 Emerald
  "#2563eb", // 1 Cobalt
  "#7c3aed", // 2 Violet
  "#b45309", // 3 Amber
  "#e11d48", // 4 Rose
  "#0891b2", // 5 Cyan
  "#4f46e5", // 6 Indigo
  "#c2410c", // 7 Coral
  "#0d9488", // 8 Teal
  "#a21caf", // 9 Plum
] as const;

const HUE_COUNT = DOMAIN_PALETTE_HEX.length;

/** Deterministic FNV-1a 32-bit hash returning a stable hue slot in `0..9`. */
export function domainHueIndex(name: string): number {
  const normalized = name.trim().toLowerCase();
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % HUE_COUNT;
}

/** CSS palette class (`mbx-c0`..`mbx-c9`) matching `--mbx-0..9` tokens. */
export function domainHueClass(name: string): string {
  return `mbx-c${domainHueIndex(name)}`;
}

/** Validates a strict 6-digit `#rrggbb` color override for custom domain badges. */
export function isHexColor(value: string | null | undefined): value is string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value.trim());
}

/** Extracts 1–2 crisp uppercase monogram letters for a domain, email, or display name. */
export function domainMonogram(name: string): string {
  const clean = name.trim().replace(/^["'<]+|["'>]+$/g, "");
  if (!clean) return "?";

  // Multi-word display name (e.g. "Tung Nguyen", "Stripe Billing")
  if (/\s/.test(clean)) {
    const words = clean.split(/[\s._@-]+/).filter(Boolean);
    const first = words[0]?.[0] ?? "";
    const second = words[1]?.[0] ?? "";
    return (first + second).toUpperCase() || "?";
  }

  // Email address (e.g. "alice.smith@acme.io" or "hello@tung.codes")
  const atIdx = clean.indexOf("@");
  if (atIdx > 0) {
    const local = clean.slice(0, atIdx);
    const domain = clean.slice(atIdx + 1);
    const parts = local.split(/[._+-]+/).filter(Boolean);
    if (parts.length >= 2) {
      return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase();
    }
    if (local.length >= 2) {
      return local.slice(0, 2).toUpperCase();
    }
    return ((local[0] ?? "") + (domain[0] ?? "")).toUpperCase() || "?";
  }

  // Domain name (e.g. "acme-labs.io", "www.tung.codes", "mail.company.dev")
  const stripped = clean
    .replace(/^https?:\/\//i, "")
    .split("/")[0]
    ?.replace(/^www\./i, "") ?? clean;
  const primaryLabel = stripped.split(".")[0] || stripped;
  const segments = primaryLabel.split(/[-_]+/).filter(Boolean);
  if (segments.length >= 2) {
    return ((segments[0]?.[0] ?? "") + (segments[1]?.[0] ?? "")).toUpperCase();
  }
  return primaryLabel.slice(0, 2).toUpperCase() || "?";
}
