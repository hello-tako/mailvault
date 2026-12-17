import PostalMime from "postal-mime";
import type { CalendarRsvpStatus } from "@mailvault/shared";
import { getObject } from "../storage/r2";

/**
 * The two "open this elsewhere" attachments a mailbox can read by itself (C9 + Phase 4 iMIP):
 * a calendar invite (with RFC 6047 RSVP reply generation) and a contact card.
 * Anything unparsable is simply absent from the response, never an error: the file is
 * unchanged and still downloadable.
 */

export interface CalendarInvite {
  summary: string | null;
  startsAt: string | null;
  endsAt: string | null;
  location: string | null;
  uid?: string | null;
  organizer?: string | null;
  method?: string | null;
  description?: string | null;
  rsvpStatus?: CalendarRsvpStatus | null;
}

export interface ParsedCalendarInviteFull extends CalendarInvite {
  dtStartRaw: string | null;
  dtEndRaw: string | null;
}

export interface VCard {
  name: string | null;
  org: string | null;
  email: string | null;
}

function unfold(raw: string): string[] {
  return raw.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
}

function unescapeIcsText(value: string): string {
  return value
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\")
    .trim();
}

function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

function pickProp(lines: string[], key: string): { value: string; params: string } | null {
  const re = new RegExp(`^${key}((?:;[^:]*)?):(.*)$`, "i");
  for (const l of lines) {
    const m = re.exec(l);
    if (m) {
      const val = m[2]!.trim();
      if (val) return { value: val, params: m[1] ?? "" };
    }
  }
  return null;
}

function pick(lines: string[], key: string): string | null {
  const hit = pickProp(lines, key);
  return hit ? unescapeIcsText(hit.value) : null;
}

/** Extract a bare lowercase email address from `mailto:`, `"Name" <email>`, or plain `email`. */
export function parseBareEmailAddress(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const unquoted = raw.replace(/"(?:\\.|[^"\\])*"/g, " ").trim();
  const angle = /<\s*([^<>\s]+)\s*>/.exec(unquoted);
  const candidate = (angle?.[1] ?? unquoted.replace(/^["']|["']$/g, ""))
    .replace(/^mailto:/i, "")
    .trim()
    .toLowerCase();
  return /^[^@\s<>]+@[^@\s<>]+$/.test(candidate) ? candidate : null;
}

function extractMailto(raw: string | null): string | null {
  return parseBareEmailAddress(raw);
}

function sliceBlock(lines: string[], blockName: string): string[] | null {
  const begin = `BEGIN:${blockName.toUpperCase()}`;
  const end = `END:${blockName.toUpperCase()}`;
  const startIdx = lines.findIndex((l) => l.trim().toUpperCase() === begin);
  if (startIdx < 0) return null;
  const endIdx = lines.findIndex((l, idx) => idx > startIdx && l.trim().toUpperCase() === end);
  return lines.slice(startIdx + 1, endIdx > startIdx ? endIdx : undefined);
}

/** iCalendar writes timestamps as 20261025T090000Z, with TZID=..., or VALUE=DATE YYYYMMDD. */
function icsWhen(prop: { value: string; params: string } | null): string | null {
  if (!prop) return null;
  const tzMatch = /(?:^|;)TZID=([^;:]+)/i.exec(prop.params);
  const tzSuffix = tzMatch?.[1] ? ` (${tzMatch[1].replace(/^"|"$/g, "")})` : "";
  const dt = prop.value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (dt) {
    const zone = dt[7] === "Z" ? " UTC" : tzSuffix;
    return `${dt[1]}-${dt[2]}-${dt[3]} ${dt[4]}:${dt[5]}${zone}`;
  }
  const dateOnly = prop.value.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (dateOnly) {
    return `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`;
  }
  return prop.value;
}

export function extractInlineVCalendar(raw: string): string | null {
  const match = /BEGIN:VCALENDAR[\s\S]*?END:VCALENDAR/i.exec(raw);
  if (!match) return null;
  return match[0].length <= 64 * 1024 ? match[0] : null;
}

export function parseInviteText(raw: string): ParsedCalendarInviteFull | null {
  if (!raw || raw.length > 64 * 1024) return null;
  const block = extractInlineVCalendar(raw) ?? raw;
  const lines = unfold(block);
  const method = pick(lines, "METHOD");
  const eventLines = sliceBlock(lines, "VEVENT");
  if (!eventLines) return null;
  const dtStartProp = pickProp(eventLines, "DTSTART");
  const dtEndProp = pickProp(eventLines, "DTEND");
  return {
    summary: pick(eventLines, "SUMMARY"),
    startsAt: icsWhen(dtStartProp),
    endsAt: icsWhen(dtEndProp),
    location: pick(eventLines, "LOCATION"),
    uid: pick(eventLines, "UID"),
    organizer: extractMailto(pickProp(eventLines, "ORGANIZER")?.value ?? null),
    method: method ? method.toUpperCase() : null,
    description: pick(eventLines, "DESCRIPTION")?.slice(0, 1000) ?? null,
    dtStartRaw: dtStartProp?.value ?? null,
    dtEndRaw: dtEndProp?.value ?? null,
  };
}

/**
 * Fallback invite extractor when a message carries an inline `text/calendar` part (or raw
 * `BEGIN:VCALENDAR` block) rather than a downloadable `.ics` attachment.
 */
export async function extractInlineInvite(input: {
  text?: string | null;
  html?: string | null;
  rawBytes?: Uint8Array | null;
}): Promise<ParsedCalendarInviteFull | null> {
  if (input.text) {
    const block = extractInlineVCalendar(input.text);
    const parsed = block ? parseInviteText(block) : null;
    if (parsed) return parsed;
  }
  if (input.html) {
    const normalized = input.html
      .replace(/<\s*br\s*\/?>/gi, "\n")
      .replace(/<\/\s*(?:p|div|li|tr|pre)\s*>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'");
    const block = extractInlineVCalendar(normalized);
    const parsed = block ? parseInviteText(block) : null;
    if (parsed) return parsed;
  }
  if (
    input.rawBytes &&
    input.rawBytes.byteLength > 0 &&
    input.rawBytes.byteLength <= 2 * 1024 * 1024
  ) {
    try {
      const mime = await PostalMime.parse(input.rawBytes);
      for (const att of mime.attachments ?? []) {
        const isCal =
          (att.mimeType ?? "").toLowerCase().startsWith("text/calendar") ||
          /\.ics$/i.test(att.filename ?? "");
        if (!isCal) continue;
        const content =
          typeof att.content === "string"
            ? att.content
            : new TextDecoder("utf-8").decode(
                att.content instanceof Uint8Array ? att.content : new Uint8Array(att.content),
              );
        const parsed = parseInviteText(content);
        if (parsed) return parsed;
      }
      if (mime.text) {
        const block = extractInlineVCalendar(mime.text);
        const parsed = block ? parseInviteText(block) : null;
        if (parsed) return parsed;
      }
    } catch {
      /* fall through to raw block extraction */
    }
    const rawText = new TextDecoder("utf-8").decode(input.rawBytes);
    const block = extractInlineVCalendar(rawText);
    if (block) return parseInviteText(block);
  }
  return null;
}

export async function readInviteFull(
  bucket: R2Bucket,
  r2Key: string,
  size: number,
): Promise<ParsedCalendarInviteFull | null> {
  if (size > 64 * 1024) return null;
  const obj = await getObject(bucket, r2Key).catch(() => null);
  if (!obj) return null;
  return parseInviteText(await obj.text());
}

export async function readInvite(
  bucket: R2Bucket,
  r2Key: string,
  size: number,
): Promise<CalendarInvite | null> {
  const full = await readInviteFull(bucket, r2Key, size);
  if (!full) return null;
  const { dtStartRaw: _s, dtEndRaw: _e, ...pub } = full;
  return pub;
}

/** Generate an RFC 6047 iMIP `METHOD:REPLY` iCalendar payload for Accept / Tentative / Decline. */
export function buildImipReplyIcs(input: {
  uid: string;
  organizer: string;
  attendee: string;
  summary: string;
  dtStartRaw: string | null;
  dtEndRaw: string | null;
  location: string | null;
  status: CalendarRsvpStatus;
  comment?: string;
}): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const lines = [
    "BEGIN:VCALENDAR",
    "PRODID:-//MailVault//Super-Webmail iMIP//EN",
    "VERSION:2.0",
    "METHOD:REPLY",
    "BEGIN:VEVENT",
    `UID:${input.uid.replace(/[\r\n]/g, "")}`,
    `DTSTAMP:${stamp}`,
    ...(input.dtStartRaw ? [`DTSTART:${input.dtStartRaw.replace(/[\r\n]/g, "")}`] : []),
    ...(input.dtEndRaw ? [`DTEND:${input.dtEndRaw.replace(/[\r\n]/g, "")}`] : []),
    `SUMMARY:${escapeIcsText(input.summary || "Calendar Event")}`,
    ...(input.location ? [`LOCATION:${escapeIcsText(input.location)}`] : []),
    `ORGANIZER:mailto:${input.organizer.replace(/^mailto:/i, "").replace(/[\r\n]/g, "")}`,
    `ATTENDEE;PARTSTAT=${input.status}:mailto:${input.attendee.replace(/^mailto:/i, "").replace(/[\r\n]/g, "")}`,
    ...(input.comment ? [`COMMENT:${escapeIcsText(input.comment)}`] : []),
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return `${lines.join("\r\n")}\r\n`;
}

export async function readVCard(
  bucket: R2Bucket,
  r2Key: string,
  size: number,
): Promise<VCard | null> {
  if (size > 64 * 1024) return null;
  const obj = await getObject(bucket, r2Key).catch(() => null);
  if (!obj) return null;
  const lines = unfold(await obj.text());
  const cardLines = sliceBlock(lines, "VCARD");
  if (!cardLines) return null;
  const rawN = pickProp(cardLines, "N")?.value;
  const formattedN = rawN
    ? rawN
        .split(";")
        .map((p) => unescapeIcsText(p))
        .filter(Boolean)
        .reverse()
        .join(" ")
    : null;
  return {
    name: pick(cardLines, "FN") ?? formattedN,
    org: pick(cardLines, "ORG"),
    email: pick(cardLines, "EMAIL"),
  };
}
