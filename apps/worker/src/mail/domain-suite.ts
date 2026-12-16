import type {
  DmarcAggregateReport,
  DmarcRecordEntry,
  DomainSecurityPolicy,
  DomainSecurityPolicyInput,
  MtaStsMode,
} from "@mailvault/shared";
import { getDomainById } from "../db/domains";
import { badRequest, notFound } from "../lib/errors";
import { newId, nowIso } from "../lib/util";
import { gunzipBase64ToText, parseDmarcAggregateXml } from "./dmarc-xml";

const DEFAULT_CF_MX = [
  "route1.mx.cloudflare.net",
  "route2.mx.cloudflare.net",
  "route3.mx.cloudflare.net",
];

interface PolicyRow {
  domain_id: string;
  mta_sts_mode: MtaStsMode;
  mta_sts_max_age: number;
  mta_sts_id: string;
  mta_sts_mx_json: string;
  tls_rpt_rua: string | null;
  dmarc_rua: string | null;
  updated_at: string;
}

interface DmarcRow {
  id: string;
  domain: string;
  org_name: string;
  report_id: string;
  date_begin: string;
  date_end: string;
  total_count: number;
  pass_count: number;
  fail_count: number;
  dkim_pass_count: number;
  spf_pass_count: number;
  records_json: string;
  ingested_at: string;
}

export function renderMtaStsPolicyText(input: {
  mode: MtaStsMode;
  maxAge: number;
  mx: string[];
}): string {
  const hosts = input.mx.length > 0 ? input.mx : DEFAULT_CF_MX;
  return [
    "version: STSv1",
    `mode: ${input.mode}`,
    ...hosts.map((h) => `mx: ${h}`),
    `max_age: ${input.maxAge}`,
  ].join("\r\n") + "\r\n";
}

function buildRecommendedDns(
  domainName: string,
  mtaStsId: string,
  tlsRptRua: string | null,
  dmarcRua: string | null,
): Array<{ type: "TXT"; name: string; content: string; purpose: string }> {
  const tlsAddr = tlsRptRua || `tls-rpt@${domainName}`;
  const dmarcAddr = dmarcRua || `dmarc@${domainName}`;
  return [
    {
      type: "TXT",
      name: `_mta-sts.${domainName}`,
      content: `v=STSv1; id=${mtaStsId}`,
      purpose: "RFC 8461 MTA-STS policy discovery",
    },
    {
      type: "TXT",
      name: `_smtp._tls.${domainName}`,
      content: `v=TLSRPTv1; rua=mailto:${tlsAddr}`,
      purpose: "RFC 8460 SMTP TLS Reporting",
    },
    {
      type: "TXT",
      name: `_dmarc.${domainName}`,
      content: `v=DMARC1; p=quarantine; rua=mailto:${dmarcAddr}; adkim=s; aspf=r; pct=100`,
      purpose: "RFC 7489 DMARC Aggregate XML Reporting",
    },
  ];
}

function parseMxJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      const list = parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
      if (list.length > 0) return list;
    }
  } catch {
    /* fallback */
  }
  return [...DEFAULT_CF_MX];
}

function newMtaStsId(): string {
  return new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
}

export async function getDomainSecurityPolicy(
  db: D1Database,
  domainId: string,
): Promise<DomainSecurityPolicy> {
  const domain = await getDomainById(db, domainId);
  if (!domain) throw notFound("Domain not found");

  const row = await db
    .prepare(`SELECT * FROM domain_security_policies WHERE domain_id = ?1`)
    .bind(domainId)
    .first<PolicyRow>();

  const mode: MtaStsMode = row?.mta_sts_mode ?? "testing";
  const maxAge = Number(row?.mta_sts_max_age ?? 604_800);
  const mtaStsId = row?.mta_sts_id ?? newMtaStsId();
  const mx = row ? parseMxJson(row.mta_sts_mx_json) : [...DEFAULT_CF_MX];
  const tlsRptRua = row?.tls_rpt_rua ?? `tls-rpt@${domain.name}`;
  const dmarcRua = row?.dmarc_rua ?? `dmarc@${domain.name}`;

  return {
    domainId: domain.id,
    domainName: domain.name,
    mtaStsMode: mode,
    mtaStsMaxAge: maxAge,
    mtaStsId,
    mtaStsMx: mx,
    tlsRptRua,
    dmarcRua,
    policyText: renderMtaStsPolicyText({ mode, maxAge, mx }),
    recommendedDns: buildRecommendedDns(domain.name, mtaStsId, tlsRptRua, dmarcRua),
    updatedAt: row?.updated_at ?? domain.updatedAt,
  };
}

export async function upsertDomainSecurityPolicy(
  db: D1Database,
  domainId: string,
  input: DomainSecurityPolicyInput,
): Promise<DomainSecurityPolicy> {
  const current = await getDomainSecurityPolicy(db, domainId);
  const nextMode = input.mtaStsMode ?? current.mtaStsMode;
  const nextMaxAge = input.mtaStsMaxAge ?? current.mtaStsMaxAge;
  const nextMx = input.mtaStsMx && input.mtaStsMx.length > 0 ? input.mtaStsMx : current.mtaStsMx;
  const nextTlsRua = input.tlsRptRua === undefined ? current.tlsRptRua : input.tlsRptRua;
  const nextDmarcRua = input.dmarcRua === undefined ? current.dmarcRua : input.dmarcRua;
  const nextId = newMtaStsId();
  const now = nowIso();

  await db
    .prepare(
      `INSERT INTO domain_security_policies (
         domain_id, mta_sts_mode, mta_sts_max_age, mta_sts_id, mta_sts_mx_json,
         tls_rpt_rua, dmarc_rua, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT(domain_id) DO UPDATE SET
         mta_sts_mode = excluded.mta_sts_mode,
         mta_sts_max_age = excluded.mta_sts_max_age,
         mta_sts_id = excluded.mta_sts_id,
         mta_sts_mx_json = excluded.mta_sts_mx_json,
         tls_rpt_rua = excluded.tls_rpt_rua,
         dmarc_rua = excluded.dmarc_rua,
         updated_at = excluded.updated_at`,
    )
    .bind(
      domainId,
      nextMode,
      nextMaxAge,
      nextId,
      JSON.stringify(nextMx),
      nextTlsRua,
      nextDmarcRua,
      now,
    )
    .run();

  return getDomainSecurityPolicy(db, domainId);
}

/** Resolve `/.well-known/mta-sts.txt` for `Host: mta-sts.<domain>` (or `?domain=<domain>`). */
export async function resolveMtaStsPolicyForHost(
  db: D1Database,
  hostOrDomain: string,
): Promise<string | null> {
  const clean = hostOrDomain
    .split(":")[0]!
    .trim()
    .toLowerCase()
    .replace(/^mta-sts\./, "");
  if (!clean) return null;

  const domainRow = await db
    .prepare(`SELECT id FROM domains WHERE lower(name) = ?1 LIMIT 1`)
    .bind(clean)
    .first<{ id: string }>();
  if (!domainRow) return null;

  const policy = await getDomainSecurityPolicy(db, domainRow.id);
  return policy.policyText;
}

function toDmarcReport(r: DmarcRow): DmarcAggregateReport {
  let records: DmarcRecordEntry[] = [];
  try {
    const parsed = JSON.parse(r.records_json) as unknown;
    if (Array.isArray(parsed)) records = parsed as DmarcRecordEntry[];
  } catch {
    records = [];
  }
  const total = Number(r.total_count ?? 0);
  const pass = Number(r.pass_count ?? 0);
  return {
    id: r.id,
    domain: r.domain,
    orgName: r.org_name,
    reportId: r.report_id,
    dateBegin: r.date_begin,
    dateEnd: r.date_end,
    totalCount: total,
    passCount: pass,
    failCount: Number(r.fail_count ?? 0),
    dkimPassCount: Number(r.dkim_pass_count ?? 0),
    spfPassCount: Number(r.spf_pass_count ?? 0),
    passRatePct: total > 0 ? Math.round((pass / total) * 1000) / 10 : 100,
    records,
    ingestedAt: r.ingested_at,
  };
}

export async function importDmarcAggregateReport(
  db: D1Database,
  input: { xml?: string; gzipBase64?: string; sourceMessageId?: string },
): Promise<DmarcAggregateReport> {
  const xmlText = input.xml?.trim()
    ? input.xml
    : input.gzipBase64?.trim()
      ? await gunzipBase64ToText(input.gzipBase64)
      : "";
  const parsed = parseDmarcAggregateXml(xmlText);
  if (!parsed) {
    throw badRequest("Input is not a valid RFC 7489 DMARC Aggregate XML (<feedback>) report.");
  }

  const id = newId();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO dmarc_reports (
         id, domain, org_name, report_id, date_begin, date_end,
         total_count, pass_count, fail_count, dkim_pass_count, spf_pass_count,
         records_json, source_message_id, ingested_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
       ON CONFLICT(org_name, report_id) DO UPDATE SET
         total_count = excluded.total_count,
         pass_count = excluded.pass_count,
         fail_count = excluded.fail_count,
         dkim_pass_count = excluded.dkim_pass_count,
         spf_pass_count = excluded.spf_pass_count,
         records_json = excluded.records_json,
         ingested_at = excluded.ingested_at`,
    )
    .bind(
      id,
      parsed.domain,
      parsed.orgName,
      parsed.reportId,
      parsed.dateBegin,
      parsed.dateEnd,
      parsed.totalCount,
      parsed.passCount,
      parsed.failCount,
      parsed.dkimPassCount,
      parsed.spfPassCount,
      JSON.stringify(parsed.records),
      input.sourceMessageId ?? null,
      now,
    )
    .run();

  const saved = (await db
    .prepare(`SELECT * FROM dmarc_reports WHERE org_name = ?1 AND report_id = ?2`)
    .bind(parsed.orgName, parsed.reportId)
    .first<DmarcRow>())!;

  return toDmarcReport(saved);
}

export async function listDmarcReports(
  db: D1Database,
  domain?: string,
  limit = 30,
): Promise<DmarcAggregateReport[]> {
  const clamped = Math.min(Math.max(limit, 1), 100);
  const { results } = domain
    ? await db
        .prepare(
          `SELECT * FROM dmarc_reports WHERE lower(domain) = lower(?1) ORDER BY date_end DESC LIMIT ?2`,
        )
        .bind(domain, clamped)
        .all<DmarcRow>()
    : await db
        .prepare(`SELECT * FROM dmarc_reports ORDER BY date_end DESC LIMIT ?1`)
        .bind(clamped)
        .all<DmarcRow>();
  return (results ?? []).map(toDmarcReport);
}
