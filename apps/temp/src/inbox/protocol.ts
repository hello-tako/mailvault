/** Wire types shared by the worker, the TempInbox DO and the browser app (DESIGN.md §13). */
export type Mode = "GREEN" | "AMBER" | "RED" | "BLACK";

export interface Summary {
  id: number;
  at: number;
  from: { name: string | null; addr: string | null };
  subject: string;
  preview: string;
  otp: { code: string; conf: number } | null;
  links: { host: string; url: string }[];
  auth: { spf: string | null; dkim: string | null; dmarc: string | null };
  size: number;
  hidden: "bank" | "gov" | null;
  spoof: boolean;
  needsClientParse: boolean;
  /** base64 raw, only on live `mail` frames when size ≤ 256 KB (sealed: the raw envelope) */
  raw?: string;
  /** Sealed Inbox: base64 `head` envelope; subject/preview/from/otp/links are empty server-side */
  sealed?: string;
}

export interface Hello {
  t: "hello";
  address: string;
  token?: string; // only on create
  expiresAt: number;
  hardCapAt: number;
  createdAt: number;
  mode: Mode;
  domains: string[];
  messages: Summary[];
  extendsLeft: number;
  /** true when this inbox stores ciphertext only (T3) */
  sealed?: boolean;
}

export type ServerFrame =
  | Hello
  | { t: "mail"; m: Summary }
  | { t: "extended"; expiresAt: number }
  | { t: "expired" }
  | { t: "mode"; mode: Mode }
  | { t: "error"; code: string; resetAt?: number; retryAfter?: number };

export const WS_CLOSE = { expired: 4410, busy: 4503, unauthorized: 4401, forbidden: 4403, rateLimited: 4429, replaced: 4409 } as const;

/** What the worker passes to the DO on deliver (already summarised by mime-lite). */
export interface DeliverInput {
  at: number;
  fromAddr: string | null;
  fromName: string | null;
  subject: string;
  preview: string;
  otp: { code: string; conf: number } | null;
  links: { host: string; url: string }[];
  auth: { spf: string | null; dkim: string | null; dmarc: string | null };
  flags: number;
  size: number;
  raw: Uint8Array | null;
  /** lower-cased domain of the From address, for "first mail from this sender" (Acceptance Map) */
  senderDomain?: string;
}
