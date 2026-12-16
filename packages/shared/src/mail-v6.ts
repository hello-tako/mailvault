import { z } from "zod";

// ── JMAP (RFC 8620 / RFC 8621) App Tokens ───────────────────────────────────

export const JMAP_ALLOWED_SCOPES = ["mail:read", "mail:write", "mail:send"] as const;

export const CreateJmapTokenInputSchema = z.object({
  label: z.string().trim().min(1).max(80),
  scopes: z
    .string()
    .trim()
    .default("mail:read,mail:write,mail:send")
    .refine(
      (raw) => {
        const parts = raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        return (
          parts.length > 0 &&
          parts.every((s) => (JMAP_ALLOWED_SCOPES as readonly string[]).includes(s))
        );
      },
      { message: "Allowed scopes: mail:read, mail:write, mail:send" },
    ),
});
export type CreateJmapTokenInput = z.infer<typeof CreateJmapTokenInputSchema>;

export interface JmapTokenSummary {
  id: string;
  label: string;
  ownerEmail: string;
  tokenHint: string;
  scopes: string;
  lastUsedAt: string | null;
  createdAt: string;
}

// ── Domain Reputation Suite (MTA-STS RFC 8461, TLS-RPT RFC 8460, DMARC XML) ─

export const MtaStsModeSchema = z.enum(["none", "testing", "enforce"]);
export type MtaStsMode = z.infer<typeof MtaStsModeSchema>;

const SAFE_MX_HOST_RE =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const SAFE_RUA_EMAIL_RE = /^[^@\s\r\n<>]+@[^@\s\r\n<>]+\.[^@\s\r\n<>]+$/;

export const DomainSecurityPolicyInputSchema = z.object({
  mtaStsMode: MtaStsModeSchema.optional(),
  mtaStsMaxAge: z.number().int().min(86_400).max(31_557_600).optional(),
  mtaStsMx: z.array(z.string().trim().regex(SAFE_MX_HOST_RE, "Invalid MX hostname")).max(16).optional(),
  tlsRptRua: z.string().trim().regex(SAFE_RUA_EMAIL_RE, "Invalid TLS-RPT email").max(254).nullable().optional(),
  dmarcRua: z.string().trim().regex(SAFE_RUA_EMAIL_RE, "Invalid DMARC RUA email").max(254).nullable().optional(),
});
export type DomainSecurityPolicyInput = z.infer<typeof DomainSecurityPolicyInputSchema>;

export interface DomainSecurityPolicy {
  domainId: string;
  domainName: string;
  mtaStsMode: MtaStsMode;
  mtaStsMaxAge: number;
  mtaStsId: string;
  mtaStsMx: string[];
  tlsRptRua: string | null;
  dmarcRua: string | null;
  policyText: string;
  recommendedDns: Array<{ type: "TXT"; name: string; content: string; purpose: string }>;
  updatedAt: string;
}

export interface DmarcRecordEntry {
  sourceIp: string;
  count: number;
  disposition: string;
  dkim: string;
  spf: string;
  headerFrom: string | null;
}

export interface DmarcAggregateReport {
  id: string;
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
  passRatePct: number;
  records: DmarcRecordEntry[];
  ingestedAt: string;
}

export const ImportDmarcXmlInputSchema = z.object({
  xml: z.string().min(40).max(2_000_000).optional(),
  gzipBase64: z.string().min(20).max(2_000_000).optional(),
  sourceMessageId: z.string().optional(),
});
export type ImportDmarcXmlInput = z.infer<typeof ImportDmarcXmlInputSchema>;

// ── OpenPGP / Armored End-to-End Encryption Keyring ─────────────────────────

export const UploadPgpKeyInputSchema = z.object({
  label: z.string().trim().min(1).max(80).default("Primary E2E Key"),
  fingerprint: z.string().trim().min(16).max(128),
  algorithm: z.string().trim().min(3).max(80).default("RSA-OAEP-2048/AES-256-GCM"),
  armoredPublicKey: z.string().trim().min(40).max(32_000),
  encryptedPrivateKey: z.string().trim().max(64_000).nullable().optional(),
  isPrimary: z.boolean().default(true),
});
export type UploadPgpKeyInput = z.infer<typeof UploadPgpKeyInputSchema>;

export interface PgpKeyRecord {
  id: string;
  ownerEmail: string;
  label: string;
  fingerprint: string;
  algorithm: string;
  armoredPublicKey: string;
  hasEncryptedPrivateBackup: boolean;
  encryptedPrivateKey?: string | null;
  isPrimary: boolean;
  createdAt: string;
  updatedAt: string;
}
