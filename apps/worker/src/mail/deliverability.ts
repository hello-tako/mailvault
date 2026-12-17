/**
 * Pure DNS deliverability & email-authentication alignment diagnostics.
 *
 * Evaluates MX, SPF (including RFC 7208 10-lookup ceiling), DKIM selector presence,
 * DMARC policy + alignment (`adkim`/`aspf`/`rua`/`pct`), MTA-STS, and TLS-RPT for a
 * managed domain and its optional `sendingVia` subdomain.
 */
export interface DnsRecordLike {
  type: string;
  name: string;
  content: string;
  priority?: number | null;
}

export type CheckSeverity = "pass" | "warn" | "fail" | "info";

export interface AlignmentCheck {
  id: string;
  label: string;
  status: CheckSeverity;
  summary: string;
  records?: string[];
  recommendation?: string;
}

export interface DeliverabilityReport {
  domain: string;
  sendingIdentity: string;
  score: number;
  grade: "A" | "B" | "C" | "D" | "F";
  spfLookups: number;
  dmarcPolicy: string | null;
  checks: AlignmentCheck[];
  recommendations: string[];
}

const CLOUDFLARE_MX = new Set([
  "route1.mx.cloudflare.net",
  "route2.mx.cloudflare.net",
  "route3.mx.cloudflare.net",
]);

function normHost(name: string): string {
  return name.trim().toLowerCase().replace(/\.+$/, "");
}

function unquoteTxt(content: string): string {
  const trimmed = content.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/"\s+"/g, "")
      .trim();
  }
  return trimmed;
}

/** Count RFC 7208 DNS-querying mechanisms inside a single SPF record (max 10 allowed). */
export function countSpfDnsLookups(spf: string): number {
  const tokens = spf.trim().split(/\s+/).slice(1);
  let count = 0;
  for (const raw of tokens) {
    const token = raw.replace(/^[+\-~?]/, "").toLowerCase();
    if (
      token.startsWith("include:") ||
      token === "a" ||
      token.startsWith("a:") ||
      token.startsWith("a/") ||
      token === "mx" ||
      token.startsWith("mx:") ||
      token.startsWith("mx/") ||
      token === "ptr" ||
      token.startsWith("ptr:") ||
      token.startsWith("exists:") ||
      token.startsWith("redirect=")
    ) {
      count += 1;
    }
  }
  return count;
}

function parseDmarcTags(record: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const part of record.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    tags.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
  }
  return tags;
}

export function assessEmailAuthAlignment(input: {
  domain: string;
  sendingVia?: string | null;
  records: DnsRecordLike[];
}): DeliverabilityReport {
  const domain = normHost(input.domain);
  const sendingIdentity = input.sendingVia ? normHost(input.sendingVia) : domain;
  const records = input.records.map((r) => ({
    type: r.type.toUpperCase(),
    name: normHost(r.name),
    content: r.type.toUpperCase() === "TXT" ? unquoteTxt(r.content) : normHost(r.content),
    priority: r.priority,
  }));

  const checks: AlignmentCheck[] = [];
  let score = 0;

  // 1. MX (20 pts) — deduplicate by lowercased target host so duplicates never inflate count
  const mxRecords = records.filter((r) => r.type === "MX" && r.name === domain);
  const cfMxRaw = mxRecords.filter((r) => CLOUDFLARE_MX.has(r.content));
  const cfMx = [...new Map(cfMxRaw.map((r) => [r.content.toLowerCase(), r])).values()];
  const otherMxRaw = mxRecords.filter((r) => !CLOUDFLARE_MX.has(r.content));
  const otherMx = [...new Map(otherMxRaw.map((r) => [r.content.toLowerCase(), r])).values()];
  const distinctCfCount = new Set(cfMx.map((r) => r.content.toLowerCase())).size;
  if (distinctCfCount === 3 && otherMx.length === 0) {
    score += 20;
    checks.push({
      id: "mx",
      label: "MX (Email Routing)",
      status: "pass",
      summary: "All 3 Cloudflare Email Routing MX records are present with no conflicts.",
      records: cfMx.map((r) => `${r.priority ?? ""} ${r.content}`.trim()),
    });
  } else if (otherMx.length > 0 && distinctCfCount > 0) {
    score += 5;
    checks.push({
      id: "mx",
      label: "MX (Email Routing)",
      status: "warn",
      summary: "Mixed Cloudflare and third-party MX records detected; mail delivery may split.",
      records: [...cfMx, ...otherMx].map((r) => `${r.priority ?? ""} ${r.content}`.trim()),
      recommendation: "Keep only one MX provider on the apex domain to avoid unpredictable routing.",
    });
  } else if (distinctCfCount > 0) {
    score += 12;
    checks.push({
      id: "mx",
      label: "MX (Email Routing)",
      status: "warn",
      summary: `Only ${distinctCfCount}/3 Cloudflare MX records configured.`,
      records: cfMx.map((r) => `${r.priority ?? ""} ${r.content}`.trim()),
      recommendation: "Ensure route1, route2, and route3.mx.cloudflare.net are all configured for redundancy.",
    });
  } else {
    checks.push({
      id: "mx",
      label: "MX (Email Routing)",
      status: "fail",
      summary: otherMx.length > 0
        ? "MX points to a non-Cloudflare provider."
        : "No MX records found on the apex domain.",
      records: otherMx.map((r) => `${r.priority ?? ""} ${r.content}`.trim()),
      recommendation: "Enable Cloudflare Email Routing or verify whether another mail host owns this domain.",
    });
  }

  // 2. SPF (20 pts)
  const spfRecords = records.filter(
    (r) => r.type === "TXT" && r.name === domain && /^v=spf1(?:\s|$)/i.test(r.content),
  );
  const sendingSpfRecords =
    sendingIdentity !== domain
      ? records.filter(
          (r) => r.type === "TXT" && r.name === sendingIdentity && /^v=spf1(?:\s|$)/i.test(r.content),
        )
      : [];
  const primarySpf = spfRecords[0]?.content ?? sendingSpfRecords[0]?.content ?? "";
  const spfLookups = primarySpf ? countSpfDnsLookups(primarySpf) : 0;

  if (spfRecords.length > 1) {
    checks.push({
      id: "spf",
      label: "SPF (Apex)",
      status: "fail",
      summary: `Multiple (${spfRecords.length}) SPF TXT records exist on ${domain}; RFC 7208 mandates a single record (PermError).`,
      records: spfRecords.map((r) => r.content),
      recommendation: "Merge all SPF mechanisms into one TXT record starting with v=spf1.",
    });
  } else if (spfRecords.length === 0) {
    checks.push({
      id: "spf",
      label: "SPF (Apex)",
      status: "fail",
      summary: `No SPF record found on ${domain}.`,
      recommendation: "Publish `v=spf1 include:_spf.mx.cloudflare.net ~all` (or merge with existing senders).",
    });
  } else if (spfLookups > 10) {
    score += 6;
    checks.push({
      id: "spf",
      label: "SPF (Apex)",
      status: "fail",
      summary: `SPF declares ${spfLookups} DNS-querying mechanisms, exceeding the RFC 7208 limit of 10.`,
      records: [primarySpf],
      recommendation: "Flatten or prune unused `include:` mechanisms so total lookups stay at or below 10.",
    });
  } else if (!/include:_spf\.mx\.cloudflare\.net/i.test(primarySpf) && sendingIdentity === domain) {
    score += 10;
    checks.push({
      id: "spf",
      label: "SPF (Apex)",
      status: "warn",
      summary: `SPF exists (${spfLookups} lookups) but does not include _spf.mx.cloudflare.net.`,
      records: [primarySpf],
      recommendation: "Add `include:_spf.mx.cloudflare.net` if sending from the apex domain via Cloudflare.",
    });
  } else {
    const strictAll = /\s[~-]all\s*$/i.test(primarySpf);
    const permissiveAll = /\s(?:\+)?all\s*$/i.test(primarySpf);
    const neutralAll = /\s\?all\s*$/i.test(primarySpf);
    score += strictAll ? 20 : permissiveAll ? 6 : 12;
    checks.push({
      id: "spf",
      label: "SPF (Apex)",
      status: strictAll ? "pass" : "warn",
      summary: strictAll
        ? `Valid single SPF record (${spfLookups}/10 DNS lookups).`
        : permissiveAll
          ? "SPF uses a permissive qualifier (+all or bare all), allowing any server to send."
          : neutralAll
            ? "SPF uses a neutral qualifier (?all) instead of enforcing softfail/fail."
            : "SPF is missing a trailing ~all or -all qualifier.",
      records: [primarySpf],
      ...(strictAll ? {} : { recommendation: "End the SPF record with `~all` (softfail) or `-all` (fail)." }),
    });
  }

  // 3. DKIM (25 pts) — CNAME selectors pass; TXT selectors must carry v=DKIM1 or p= with non-empty p=
  const classifyDkimRecord = (r: { type: string; content: string }): "valid" | "revoked" | "invalid" => {
    if (r.type === "CNAME") return r.content.length > 0 ? "valid" : "invalid";
    const tags = parseDmarcTags(r.content);
    const v = tags.get("v");
    const hasP = tags.has("p");
    if (!hasP && (!v || v.toUpperCase() !== "DKIM1")) return "invalid";
    if (v !== undefined && v.toUpperCase() !== "DKIM1") return "invalid";
    const pVal = (tags.get("p") ?? "").replace(/\s+/g, "");
    if (!hasP) return "invalid";
    return pVal.length > 0 ? "valid" : "revoked";
  };

  const dkimSuffix = `._domainkey.${sendingIdentity}`;
  const dkimRecords = records.filter(
    (r) =>
      (r.type === "CNAME" || r.type === "TXT") &&
      (r.name.endsWith(dkimSuffix) || r.name.endsWith(`._domainkey.${domain}`)),
  );
  const matchingDkim = dkimRecords.filter((r) => r.name.endsWith(dkimSuffix));
  const validMatchingDkim = matchingDkim.filter((r) => classifyDkimRecord(r) === "valid");
  const revokedMatchingDkim = matchingDkim.filter((r) => classifyDkimRecord(r) === "revoked");
  const invalidMatchingDkim = matchingDkim.filter((r) => classifyDkimRecord(r) === "invalid");
  const validApexDkim = dkimRecords.filter((r) => classifyDkimRecord(r) === "valid");

  if (validMatchingDkim.length > 0) {
    score += 25;
    checks.push({
      id: "dkim",
      label: `DKIM (${sendingIdentity})`,
      status: "pass",
      summary: `Found ${validMatchingDkim.length} active DKIM selector record(s) under ${sendingIdentity}.`,
      records: validMatchingDkim.map((r) => `${r.type} ${r.name} -> ${r.content.slice(0, 80)}`),
    });
  } else if (revokedMatchingDkim.length > 0) {
    checks.push({
      id: "dkim",
      label: `DKIM (${sendingIdentity})`,
      status: "fail",
      summary: `DKIM selector record(s) under ${sendingIdentity} are revoked (empty p= tag) with no active key.`,
      records: revokedMatchingDkim.map((r) => `${r.type} ${r.name} -> ${r.content.slice(0, 80)}`),
      recommendation: `Publish an active DKIM selector with a non-empty public key (p=...) for ${sendingIdentity}.`,
    });
  } else if (invalidMatchingDkim.length > 0) {
    checks.push({
      id: "dkim",
      label: `DKIM (${sendingIdentity})`,
      status: "fail",
      summary: `DKIM TXT record(s) under ${sendingIdentity} are malformed (missing v=DKIM1 or p= public key).`,
      records: invalidMatchingDkim.map((r) => `${r.type} ${r.name} -> ${r.content.slice(0, 80)}`),
      recommendation: `Fix or re-publish valid DKIM TXT records containing v=DKIM1 and a non-empty p= key for ${sendingIdentity}.`,
    });
  } else if (validApexDkim.length > 0) {
    score += 12;
    checks.push({
      id: "dkim",
      label: `DKIM (${sendingIdentity})`,
      status: "warn",
      summary: `DKIM exists on ${domain} but not specifically on sending identity ${sendingIdentity}.`,
      records: validApexDkim.map((r) => `${r.type} ${r.name}`),
      recommendation: `Onboard ${sendingIdentity} in Cloudflare Email Sending so aligned DKIM keys are published.`,
    });
  } else {
    checks.push({
      id: "dkim",
      label: `DKIM (${sendingIdentity})`,
      status: "fail",
      summary: `No valid DKIM selector records found for ${sendingIdentity}.`,
      recommendation: `Enable Cloudflare Email Sending for ${sendingIdentity} to publish DKIM CNAME/TXT records.`,
    });
  }

  // 4. DMARC (25 pts)
  const dmarcName = `_dmarc.${domain}`;
  const dmarcRecords = records.filter(
    (r) => r.type === "TXT" && r.name === dmarcName && /^v=DMARC1\b/i.test(r.content),
  );
  let dmarcPolicy: string | null = null;
  if (dmarcRecords.length > 1) {
    checks.push({
      id: "dmarc",
      label: "DMARC",
      status: "fail",
      summary: `Multiple (${dmarcRecords.length}) DMARC records exist on ${dmarcName}; receivers may ignore all of them.`,
      records: dmarcRecords.map((r) => r.content),
      recommendation: "Keep exactly one TXT record at _dmarc.",
    });
  } else if (dmarcRecords.length === 0) {
    checks.push({
      id: "dmarc",
      label: "DMARC",
      status: "fail",
      summary: `No DMARC policy published at ${dmarcName}.`,
      recommendation: `Publish \`v=DMARC1; p=quarantine; rua=mailto:dmarc@${domain}; adkim=r; aspf=r; pct=100\`.`,
    });
  } else {
    const raw = dmarcRecords[0]!.content;
    const tags = parseDmarcTags(raw);
    dmarcPolicy = (tags.get("p") ?? "").toLowerCase() || null;
    const hasRua = Boolean(tags.get("rua"));
    const rawPct = Number.parseInt(tags.get("pct") ?? "100", 10);
    const pct = Number.isFinite(rawPct) ? Math.min(100, Math.max(0, rawPct)) : 100;
    if (dmarcPolicy === "reject" || dmarcPolicy === "quarantine") {
      const monitoringBase = 12;
      const enforcementBonus = (hasRua ? 25 : 21) - monitoringBase;
      score += Math.round(monitoringBase + (enforcementBonus * pct) / 100);
      const recs: string[] = [];
      if (!hasRua) recs.push(`Add \`rua=mailto:dmarc@${domain}\` to receive aggregate DMARC reports.`);
      if (pct < 100) {
        recs.push(`Raise DMARC \`pct=${pct}\` to \`pct=100\` once monitoring confirms legitimate mail passes.`);
      }
      checks.push({
        id: "dmarc",
        label: "DMARC",
        status: hasRua && pct === 100 ? "pass" : "warn",
        summary: `Enforcing policy p=${dmarcPolicy} (pct=${pct}${hasRua ? ", rua configured" : ", no rua"}).`,
        records: [raw],
        ...(recs.length > 0 ? { recommendation: recs.join(" ") } : {}),
      });
    } else {
      score += 12;
      checks.push({
        id: "dmarc",
        label: "DMARC",
        status: "warn",
        summary: `Monitoring-only policy p=${dmarcPolicy ?? "missing"}; does not block spoofed mail.`,
        records: [raw],
        recommendation: "After verifying DKIM/SPF pass rates, upgrade DMARC from p=none to p=quarantine or p=reject.",
      });
    }
  }

  // 5. MTA-STS & TLS-RPT (10 pts bonus)
  const hasMtaSts = records.some(
    (r) => r.type === "TXT" && r.name === `_mta-sts.${domain}` && /^v=STSv1\b/i.test(r.content),
  );
  const hasTlsRpt = records.some(
    (r) => r.type === "TXT" && r.name === `_smtp._tls.${domain}` && /^v=TLSRPTv1\b/i.test(r.content),
  );
  if (hasMtaSts && hasTlsRpt) {
    score += 10;
    checks.push({
      id: "transport",
      label: "MTA-STS & TLS-RPT",
      status: "pass",
      summary: "Both MTA-STS policy discovery and SMTP TLS reporting TXT records are published.",
    });
  } else {
    if (hasMtaSts || hasTlsRpt) score += 5;
    checks.push({
      id: "transport",
      label: "MTA-STS & TLS-RPT",
      status: "info",
      summary: hasMtaSts
        ? "MTA-STS is present; TLS-RPT is not yet published."
        : hasTlsRpt
          ? "TLS-RPT is present; MTA-STS is not yet published."
          : "Optional transport security records (_mta-sts and _smtp._tls) are not yet published.",
      recommendation: "Publish _mta-sts and _smtp._tls TXT records to enforce encrypted inbound SMTP.",
    });
  }

  const grade: DeliverabilityReport["grade"] =
    score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : score >= 40 ? "D" : "F";
  const recommendations = checks
    .map((c) => c.recommendation)
    .filter((r): r is string => Boolean(r));

  return {
    domain,
    sendingIdentity,
    score,
    grade,
    spfLookups,
    dmarcPolicy,
    checks,
    recommendations,
  };
}
