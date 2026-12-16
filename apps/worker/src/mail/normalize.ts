/**
 * Address normalization for deterministic alias lookup (section 10).
 * Our aliases always use lowercase local parts and domains, so inbound matching
 * lowercases both. Sub-addresses (user+tag) are preserved verbatim (lowercased);
 * we never create '+' aliases, so such recipients simply fail to match and are
 * rejected — which is the safe, intended behavior.
 */

export function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/^\[|\]$/g, "");
}

export interface SplitAddress {
  local: string;
  domain: string;
  valid: boolean;
}

/** Splits at the LAST '@' so odd local parts (quotes, dots) don't break parsing. */
export function splitAddress(address: string): SplitAddress {
  const trimmed = address.trim();
  // Reject control chars, spaces, or stray angle brackets in bare addr-spec.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f<>]/.test(trimmed)) {
    return { local: "", domain: "", valid: false };
  }
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at === trimmed.length - 1) {
    return { local: "", domain: "", valid: false };
  }
  const local = trimmed.slice(0, at);
  const domain = normalizeDomain(trimmed.slice(at + 1));
  if (
    !domain ||
    (domain !== "localhost" && (!domain.includes(".") || domain.startsWith(".") || domain.endsWith(".")))
  ) {
    return { local: "", domain: "", valid: false };
  }
  return { local, domain, valid: true };
}

/** Normalized lowercase full address used as the D1 lookup key. */
export function normalizeLookupAddress(address: string): string {
  const { local, domain, valid } = splitAddress(address);
  if (!valid) return "";
  return `${local.toLowerCase()}@${domain}`;
}

/**
 * Every bare address in a header value.
 *
 * `Name <a@b>, "Other" <c@d>` is what `From`, `Reply-To` and `To` actually look like after
 * parsing, so taking the last `@` of the whole string would answer a two-recipient message
 * with one address and the wrong domain. Angle brackets win when present; a value without
 * them is treated as a single bare address, which is how these fields arrive from most
 * mailers.
 */
function splitHeaderItems(raw: string): string[] {
  const items: string[] = [];
  let current = "";
  let inQuotes = false;
  let angleDepth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "\\") {
      current += raw.slice(i, i + 2);
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes) {
      if (ch === "<") angleDepth += 1;
      else if (ch === ">" && angleDepth > 0) angleDepth -= 1;
      else if (ch === "," && angleDepth === 0) {
        if (current.trim()) items.push(current.trim());
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

export function addressesOf(value: string | null | undefined): string[] {
  if (!value) return [];
  const results: string[] = [];
  for (const item of splitHeaderItems(value)) {
    const unquoted = item.replace(/"(?:\\.|[^"\\])*"/g, " ");
    const angle = /<\s*([^<>\s]+)\s*>/.exec(unquoted);
    const candidate = angle?.[1] ?? stripDisplayName(item);
    const norm = normalizeLookupAddress(candidate);
    if (norm) results.push(norm);
  }
  return [...new Set(results)];
}

/** `"Acme, Inc." <x@y>` or plain `x@y` — quotes make a naive comma split wrong. */
function stripDisplayName(part: string): string {
  const trimmed = part.trim();
  const quoted = /^"[^"]*"\s*(.*)$/.exec(trimmed);
  if (quoted) return quoted[1] ?? "";
  const colon = trimmed.lastIndexOf(":");
  return colon > 0 && !trimmed.includes("@", colon) ? trimmed.slice(colon + 1) : trimmed;
}
