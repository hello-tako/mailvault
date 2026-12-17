import type { DmarcRecordEntry } from "@mailvault/shared";
import { badRequest } from "../lib/errors";

const MAX_DMARC_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_DMARC_RECORDS = 10_000;

export interface ParsedDmarcAggregateReport {
  domain: string;
  orgName: string;
  reportId: string;
  dateBegin: string;
  dateEnd: string;
  totalCount: number;
  passCount: number;
  failCount: number;
  dkimPassCount: number;
  spfPassCount: number;
  records: DmarcRecordEntry[];
}

function unescapeXml(raw: string): string {
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

function tagText(xml: string, tag: string): string | null {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i");
  const m = re.exec(xml);
  return m?.[1] ? unescapeXml(m[1]) : null;
}

function toIsoEpoch(raw: string | null): string {
  const secs = Number(raw ?? "");
  if (Number.isFinite(secs) && secs > 0) {
    return new Date(secs * 1000).toISOString();
  }
  return new Date().toISOString();
}

/**
 * XXE-safe RFC 7489 DMARC Aggregate XML parser (pure string parsing, zero DOM/DTD evaluation).
 */
export function parseDmarcAggregateXml(rawXml: string): ParsedDmarcAggregateReport | null {
  if (!rawXml || new TextEncoder().encode(rawXml).byteLength > MAX_DMARC_INPUT_BYTES) return null;
  if (!/<feedback[\s>]/i.test(rawXml)) return null;
  // Strip any DOCTYPE / ENTITY declarations defensively
  const xml = rawXml.replace(/<!DOCTYPE[\s\S]*?>/gi, "");

  const metadata = tagText(xml, "report_metadata") ?? xml;
  const policy = tagText(xml, "policy_published") ?? xml;

  const orgName = tagText(metadata, "org_name") ?? "unknown";
  const reportId = tagText(metadata, "report_id");
  const domain = (tagText(policy, "domain") ?? "").toLowerCase();
  if (!reportId || !domain) return null;

  const dateRange = tagText(metadata, "date_range") ?? metadata;
  const dateBegin = toIsoEpoch(tagText(dateRange, "begin"));
  const dateEnd = toIsoEpoch(tagText(dateRange, "end"));

  const records: DmarcRecordEntry[] = [];
  const recRe = /<record(?:\s[^>]*)?>([\s\S]*?)<\/record>/gi;
  let match: RegExpExecArray | null;
  let totalCount = 0;
  let passCount = 0;
  let failCount = 0;
  let dkimPassCount = 0;
  let spfPassCount = 0;

  while ((match = recRe.exec(xml)) !== null) {
    const block = match[1] ?? "";
    const rowBlock = tagText(block, "row") ?? block;
    const polEval = tagText(rowBlock, "policy_evaluated") ?? rowBlock;
    const idsBlock = tagText(block, "identifiers") ?? block;

    const sourceIp = tagText(rowBlock, "source_ip") ?? "0.0.0.0";
    const count = Math.max(Number(tagText(rowBlock, "count") ?? 1) || 1, 0);
    const disposition = (tagText(polEval, "disposition") ?? "none").toLowerCase();
    const dkim = (tagText(polEval, "dkim") ?? "fail").toLowerCase();
    const spf = (tagText(polEval, "spf") ?? "fail").toLowerCase();
    const headerFrom = tagText(idsBlock, "header_from")?.toLowerCase() ?? null;

    totalCount += count;
    const dkimOk = dkim === "pass";
    const spfOk = spf === "pass";
    if (dkimOk) dkimPassCount += count;
    if (spfOk) spfPassCount += count;
    if (dkimOk || spfOk) passCount += count;
    else failCount += count;

    records.push({ sourceIp, count, disposition, dkim, spf, headerFrom });
    if (records.length >= MAX_DMARC_RECORDS) break;
  }

  return {
    domain,
    orgName,
    reportId,
    dateBegin,
    dateEnd,
    totalCount,
    passCount,
    failCount,
    dkimPassCount,
    spfPassCount,
    records,
  };
}

/** Decompress a base64-encoded `.xml.gz` DMARC aggregate report with a hard 2 MiB output ceiling. */
export async function gunzipBase64ToText(gzipBase64: string): Promise<string> {
  let binary: string;
  try {
    binary = atob(gzipBase64.replace(/\s+/g, ""));
  } catch {
    throw badRequest("Invalid base64 encoding for DMARC gzip report.");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);

  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_DMARC_INPUT_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw badRequest("Decompressed DMARC XML exceeds the 2 MiB limit.");
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("2 MiB")) throw err;
    throw badRequest("Corrupt or unsupported gzip DMARC report.");
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(out);
}
