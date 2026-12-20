export const SOVEREIGN_VERSION = "4.0.0-sovereign";

export interface D1Meta {
  changes?: number;
  rows_read?: number;
  rows_written?: number;
  last_row_id?: number;
}

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta?: D1Meta;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec?(query: string): Promise<unknown>;
}

export interface R2HTTPMetadata {
  contentType?: string;
  contentDisposition?: string;
  cacheControl?: string;
}

export interface R2PutOptions {
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
}

export interface R2ObjectBody {
  readonly key: string;
  readonly size: number;
  readonly httpMetadata?: R2HTTPMetadata;
  readonly body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

export type R2PutValue =
  | ReadableStream<Uint8Array>
  | ArrayBuffer
  | ArrayBufferView
  | string
  | Blob;

export interface R2Bucket {
  get(key: string): Promise<R2ObjectBody | null>;
  put(key: string, value: R2PutValue, options?: R2PutOptions): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
}

export interface EmailAddressInput {
  name: string;
  email: string;
}

export interface SendEmailPayload {
  from: string | EmailAddressInput;
  to: string | EmailAddressInput | Array<string | EmailAddressInput>;
  cc?: string | EmailAddressInput | Array<string | EmailAddressInput>;
  bcc?: string | EmailAddressInput | Array<string | EmailAddressInput>;
  replyTo?: string | EmailAddressInput;
  subject: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
}

export interface SendEmailResult {
  messageId?: string;
}

export interface SendEmail {
  send(message: SendEmailPayload): Promise<SendEmailResult | void>;
}

export interface Ai {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export interface ForwardableEmailMessage {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize?: number;
  setReject?(reason: string): void;
  forward?(rcptTo: string, headers?: Headers): Promise<void>;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface SovereignEnv {
  DB?: D1Database;
  MAIL_BUCKET?: R2Bucket;
  AI?: Ai;
  EMAIL?: SendEmail;
  OWNER_ACCESS_KEY?: string;
  MAIL_WORKER_NAME?: string;
  MAILVAULT_BUNDLE_VERSION?: string;
  MAILVAULT_BUNDLE_SHA256?: string;
}

export type MessageDirection = "IN" | "OUT";
export type AuthVerdict = "PASS" | "FAIL" | "UNVERIFIED";
export type AuthResultStatus =
  | "pass"
  | "fail"
  | "softfail"
  | "neutral"
  | "none"
  | "temperror"
  | "permerror";
export interface AuthResults {
  spf: AuthResultStatus;
  dkim: AuthResultStatus;
  dmarc: AuthResultStatus;
  raw: string | null;
}
export type AliasStatus = "ACTIVE" | "PAUSED" | "DISABLED";
export type AssignmentStatus = "OPEN" | "PENDING" | "RESOLVED";
export type MessageFolder =
  | "inbox"
  | "unread"
  | "starred"
  | "sent"
  | "archived"
  | "spam"
  | "trash"
  | "all";

export interface ParsedAttachment {
  filename: string;
  contentType: string;
  size: number;
  contentId: string | null;
  isInline: boolean;
  bytes: Uint8Array;
}

export interface ParsedInboundEmail {
  sender: string;
  senderName: string | null;
  subject: string;
  preview: string;
  textBody: string | null;
  htmlBody: string | null;
  otpCode: string | null;
  messageIdHeader: string | null;
  inReplyTo: string | null;
  references: string[];
  threadKey: string;
  authVerdict: AuthVerdict;
  authResults: AuthResults;
  dedupeKey: string;
  attachments: ParsedAttachment[];
}

export interface MessageRow {
  id: string;
  dedupe_key?: string | null;
  direction?: string | null;
  thread_key?: string | null;
  message_id_header?: string | null;
  in_reply_to?: string | null;
  auth_verdict?: string | null;
  auth_results_json?: string | null;
  ai_decision_json?: string | null;
  mailbox_domain?: string | null;
  mailbox_address?: string | null;
  sender: string;
  sender_name?: string | null;
  recipient: string;
  subject: string;
  preview: string;
  text_body?: string | null;
  html_body?: string | null;
  otp_code?: string | null;
  raw_key?: string | null;
  has_attachments?: number | null;
  is_read?: number | null;
  starred?: number | null;
  archived?: number | null;
  trashed?: number | null;
  is_spam?: number | null;
  received_at: string;
}

export interface AttachmentRow {
  id: string;
  message_id: string;
  filename: string;
  content_type: string;
  size_bytes?: number | null;
  r2_key: string;
  content_id?: string | null;
  is_inline?: number | null;
  created_at: string;
}

export interface AliasRow {
  address: string;
  label?: string | null;
  status: string;
  from_name?: string | null;
  signature_html?: string | null;
  created_at: string;
}

export interface AssignmentRow {
  message_id: string;
  assignee_email?: string | null;
  status: string;
  updated_by?: string | null;
  updated_at: string;
}

export interface InternalNoteRow {
  id: string;
  message_id: string;
  author_email: string;
  author_name?: string | null;
  body: string;
  created_at: string;
}

export interface SovereignAssignmentDto {
  messageId: string;
  assigneeEmail: string | null;
  status: AssignmentStatus;
  updatedBy: string | null;
  updatedAt: string;
}

export interface SovereignInternalNoteDto {
  id: string;
  messageId: string;
  authorEmail: string;
  authorName: string | null;
  body: string;
  createdAt: string;
}

export interface SovereignCorrespondentDto {
  address: string;
  name: string | null;
  lastSeen: string;
  outgoing: boolean;
}

export interface MailboxDomainCount {
  domain: string;
  total: number;
  unread: number;
}

export interface SovereignAttachmentDto {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  sizeBytes: number;
  contentId: string | null;
  isInline: boolean;
  createdAt: string;
}

export interface SovereignMessageSummary {
  id: string;
  direction: MessageDirection;
  threadKey: string | null;
  messageIdHeader: string | null;
  inReplyTo: string | null;
  authVerdict: string | null;
  authResults: AuthResults | null;
  aiDecision: Record<string, unknown> | null;
  mailboxDomain: string | null;
  mailboxAddress: string | null;
  sender: string;
  senderName: string | null;
  recipient: string;
  subject: string;
  preview: string;
  otpCode: string | null;
  hasRaw: boolean;
  hasAttachments: boolean;
  isRead: boolean;
  starred: boolean;
  archived: boolean;
  trashed: boolean;
  isSpam: boolean;
  receivedAt: string;
}

export interface SovereignMessageDetail extends SovereignMessageSummary {
  textBody: string | null;
  htmlBody: string | null;
  remoteImagesBlocked?: number;
  attachments: SovereignAttachmentDto[];
  thread: SovereignThreadItem[];
  assignment: SovereignAssignmentDto | null;
  notes: SovereignInternalNoteDto[];
}

export interface SovereignThreadItem {
  id: string;
  direction: MessageDirection;
  sender: string;
  senderName: string | null;
  recipient: string;
  subject: string;
  preview: string;
  isRead: boolean;
  starred: boolean;
  hasAttachments: boolean;
  receivedAt: string;
}

export interface SovereignAliasDto {
  address: string;
  label: string | null;
  status: AliasStatus;
  fromName: string | null;
  signatureHtml: string | null;
  createdAt: string;
}

export interface FolderCounts {
  inbox: number;
  unread: number;
  starred: number;
  sent: number;
  archived: number;
  spam: number;
  trash: number;
  all: number;
}
