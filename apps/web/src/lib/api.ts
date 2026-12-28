import type {
  BriefingDigest,
  BriefingSettings,
  LedgerOverview,
  LedgerSubscriptionStatus,
  LedgerSubscriptionView,
  AddressReuse,
  AiConfigStatus,
  AiGenerationOutcome,
  Alias,
  AliasDetail,
  AliasMemberPermission,
  AliasMemberRole,
  AuthPolicy,
  BillingCheckoutInput,
  BillingInvoice,
  BillingProvider,
  BulkMessageAction,
  BulkMessageResult,
  ByocAliasCount,
  ByocAssignment,
  ByocBulkMessagesInput,
  ByocConnectInput,
  ByocConnectionSummary,
  ByocCorrespondent,
  ByocCreateAliasInput,
  ByocCreateZoneInput,
  ByocCreateZoneResult,
  ByocDeploymentView,
  ByocDeliverabilityResult,
  ByocDomainSummary,
  ByocExpressSetupInput,
  ByocExpressSetupResult,
  ByocHealResult,
  ByocInternalNote,
  ByocMailboxAlias,
  ByocMailboxCounts,
  ByocMailboxDomainStat,
  ByocMailboxMessage,
  ByocMarkAllReadInput,
  ByocPatchAliasInput,
  ByocPatchDomainInput,
  ByocPatchMessageInput,
  ByocPreflightInput,
  ByocPreflightResult,
  ByocProbeInput,
  ByocProbeResult,
  ByocProvisionInput,
  ByocProvisionStep,
  ByocProvisioningEventView,
  ByocRoutingAddressInput,
  ByocSendEmailInput,
  ByocStepInput,
  ByocTokenGuide,
  CalendarRsvpInput,
  CalendarRsvpRecord,
  ComposeInput,
  ContactRecord,
  CreateAliasInput,
  CreateJmapTokenInput,
  CreateLabelInput,
  CreateMailTemplateInput,
  CreatePortalLinkInput,
  DashboardStats,
  DmarcAggregateReport,
  Domain,
  DomainSecurityPolicy,
  DomainSecurityPolicyInput,
  DriftReport,
  FleetDeployInput,
  FleetNode,
  FleetNodeHealthResult,
  FleetRelease,
  FleetRolloutInput,
  FleetRotateKeyInput,
  FollowUpNudgeReason,
  Health,
  ImportDmarcXmlInput,
  JmapTokenSummary,
  Label,
  LabelTag,
  MailTemplate,
  MailboxShardInfo,
  MessageAiDecision,
  MessageAssignment,
  MessageAssignmentInput,
  MessageDetail,
  MessageInternalNote,
  MessageLabelsPatch,
  MessageListQuery,
  MessageCounters,
  MessagePresenceViewer,
  OwnerDomainHealResult,
  OwnerProbeCheckResult,
  Paginated,
  Passkey,
  PgpKeyRecord,
  PlanEntitlements,
  PortalLink,
  PortalLinkCreated,
  PreflightResult,
  ProvisionOutcome,
  PublishFleetReleaseInput,
  PushOutcome,
  MessageSummary,
  Rule,
  RuleAction,
  RuleExtractMode,
  RuleMatch,
  RecipientSuggestion,
  ReplyInput,
  ImportAliasesInput,
  ImportAliasesResult,
  ForwardInput,
  SaasLoginInput,
  SaasRegisterInput,
  SaasSessionView,
  SendOutcome,
  SendingPreview,
  SmartReplyOption,
  SmartReplyRequest,
  StagedAttachmentSummary,
  SummarizeRequest,
  ThreadSummary,
  UnsubscribeOutcome,
  UpdateAiConfigInput,
  UpdateAliasInput,
  UpdateContactInput,
  UpdateDomainMetadataInput,
  UpdateLabelInput,
  UpdateMailTemplateInput,
  UploadPgpKeyInput,
  UpsertContactInput,
  SaasSessionItem,
  WorkspaceBillingSummary,
  WorkspaceInvitationPreview,
  WorkspaceInvitationView,
  WorkspaceInviteMemberInput,
  WorkspaceListItem,
  WorkspaceRole,
  ScreenerDecideResult,
  AliasFirewall,
  AliasFirewallSummary,
  FirewallBreachCheck,
  FirewallBurnResult,
  FirewallSenderDecisionResult,
  ScreenerList,
  ScreenerSettingsResult,
  ScreenerUndoResult,
  SenderDecision,
  SenderDecisionScope,
  SenderDecisionValue,
} from "@mailvault/shared";
import { grantHeaders } from "./grant";

/**
 * WebAuthn option objects as they travel over the wire. The browser types for them are
 * tied to `BufferSource`, which is not what JSON carries, so they stay loose here and the
 * WebAuthn library does the conversion at the boundary.
 */
export type CheckoutProvider = BillingProvider;

export interface PasskeyOptions {
  options: unknown;
  challenge: string;
}

export interface StepUpOptions {
  options: unknown;
  challenge: string;
}

export interface SecurityStatus {
  passkeys: Passkey[];
  enrolled: boolean;
  rpId: string | null;
}

const BASE = "/api";

export class ApiClientError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

export const SESSION_EXPIRED_EVENT = "mailvault:session-expired";

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(BASE + path, { ...init, redirect: "manual" });
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
    }
    throw new ApiClientError(401, "SESSION_EXPIRED", "Session expired — reload to sign in again");
  }
  const text = await res.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      /* non-JSON (shouldn't happen); fall through to error below */
    }
  }
  if (!res.ok) {
    if (res.status === 401 && typeof window !== "undefined") {
      window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
    }
    const err = (body as { error?: { code?: string; message?: string; details?: unknown } })?.error;
    throw new ApiClientError(
      res.status,
      err?.code ?? "ERROR",
      err?.message ?? `Request failed (${res.status})`,
      err?.details,
    );
  }
  return body as T;
}

// The Worker requires this custom header on state-changing calls as a CSRF signal, and
// looks for the step-up grant on the ones that cannot be undone.
/** A send still waiting for its moment (B6). */
export interface ScheduledSend {
  id: string;
  kind: string;
  sendAt: string;
  subject: string | null;
  to: string | null;
}

/** An address the owner chose to keep (B10 + Phase 4 VIP Contacts Hub). */
export type Contact = ContactRecord;

/** A draft as the vault keeps it (B4). */
export interface Draft {
  id: string;
  fromAddress: string | null;
  to: string | null;
  cc: string | null;
  bcc: string | null;
  subject: string | null;
  text: string | null;
  replyToMessageId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One browser holding a push subscription (D4). */
export interface PushDevice {
  id: string;
  label: string | null;
  userAgent: string | null;
  fails: number;
  lastOkAt: string | null;
  createdAt: string;
}

/** Which mail may interrupt (D1). Mirrors the worker's notification_prefs row. */
export interface NotificationPref {
  id: string;
  scopeType: "alias" | "sender_domain";
  scopeValue: string;
  action: "all" | "mute";
}

function mutation(body?: unknown, method = "POST"): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json", "x-mailvault": "1", ...grantHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

function sendingMutation(body: unknown, key: string): RequestInit {
  const init = mutation(body);
  return { ...init, headers: { ...init.headers, "Idempotency-Key": key } };
}

function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : "";
}

/** IMAP/SMTP gateway ("Thêm vào Gmail/Outlook"). */
export interface GatewaySetup {
  enabled: boolean;
  imap: { host: string; port: number; security: string; altPort: number; altSecurity: string };
  smtp: { host: string; port: number; security: string; altPort: number; altSecurity: string };
  usernameIs: string;
  purgeAllowed: boolean;
}
export interface GatewayAppPassword {
  id: string;
  aliasId: string;
  aliasAddress: string | null;
  label: string;
  hint: string;
  scopes: Array<"imap" | "smtp">;
  createdAt: string;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  lastUsedProto: string | null;
  revokedAt: string | null;
}
export interface GatewayAuthEvent {
  id: string;
  at: string;
  username: string;
  proto: string;
  remoteIp: string | null;
  outcome: string;
  client: string | null;
}

export interface GatewayActivity {
  passwordId: string;
  aliasAddress: string | null;
  createdAt: string;
  revoked: boolean;
  imap: { ok: boolean; at: string | null; client: string | null };
  smtp: { ok: boolean; at: string | null; client: string | null };
  lastFailure: { outcome: string; proto: "imap" | "smtp"; at: string } | null;
}
export interface GatewayHealth {
  online: boolean;
  mode?: string | null;
  workerApiOk?: boolean;
  tlsDaysLeft?: number | null;
  checkedAt: string;
  reason: string | null;
}
/** Gmail-exit importer job, as the owner sees it (never the source password). */
export interface ImportJob {
  id: string;
  aliasId: string;
  aliasAddress: string | null;
  provider: "gmail" | "imap" | string;
  host: string;
  port: number;
  security: "tls" | "starttls";
  username: string;
  scope: "inbox" | "all";
  sinceDate: string | null;
  status: "queued" | "running" | "paused" | "done" | "failed" | "cancelled";
  errorCode: string | null;
  errorDetail: string | null;
  total: number;
  imported: number;
  skippedDuplicate: number;
  skippedLarge: number;
  failed: number;
  bytesImported: number;
  maxMessages: number;
  credentialHeld: boolean;
  active: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  folders: Array<{ folder: string; total: number; done: number }>;
}
export interface CreateImportInput {
  aliasId: string;
  provider: "gmail" | "imap";
  host?: string;
  port?: number;
  username: string;
  password: string;
  scope: "inbox" | "all";
  sinceDate?: string | null;
}
/** Agent & QA inbox (Settings › Hộp thư cho AI agent & kiểm thử). */
export type AgentScope = "read" | "wait" | "send" | "namespaces";
export interface AgentKey {
  id: string;
  label: string;
  hint: string;
  scopes: AgentScope[];
  aliasIds: string[];
  aliases: Array<{ id: string; address: string }>;
  ratePerMin: number;
  dailySendLimit: number;
  createdBy: string | null;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}
export interface AgentWebhook {
  id: string;
  label: string;
  url: string;
  secretHint: string;
  events: string[];
  aliasIds: string[];
  createdAt: string;
  disabledAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
}
export interface AgentNamespace {
  id: string;
  aliasId: string;
  address: string;
  tag: string;
  label: string | null;
  createdAt: string;
  expiresAt: string;
  expired: boolean;
}
export interface AgentSendRequest {
  id: string;
  keyId: string | null;
  keyLabel: string | null;
  aliasId: string;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  replyToMessageId: string | null;
  reason: string | null;
  status: "PENDING" | "APPROVED" | "SENT" | "FAILED" | "REJECTED" | "EXPIRED" | "CANCELLED";
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  error: { code: string; message: string } | null;
}
export interface AgentOverview {
  endpoints: { rest: string; mcp: string };
  keys: AgentKey[];
  webhooks: AgentWebhook[];
  namespaces: AgentNamespace[];
  pending: AgentSendRequest[];
  recent: AgentSendRequest[];
  quarantinedCount: number;
  limits: { maxKeys: number; maxWebhooks: number };
}
export interface AgentQuarantineItem {
  messageId: string;
  risk: string;
  score: number;
  reasons: string[];
  subject: string | null;
  from: string | null;
  alias: string | null;
  receivedAt: string;
}
export interface MessageSafetyVerdict {
  risk: "none" | "low" | "high";
  score: number;
  quarantined: boolean;
  released: boolean;
  reasons: string[];
  hiddenChars: number;
}

export const api = {
  agentOverview: () => request<AgentOverview>("/agent-inbox/overview"),
  createAgentKey: (input: {
    label: string;
    scopes: AgentScope[];
    aliasIds: string[];
    ratePerMin?: number;
    dailySendLimit?: number;
    expiresInDays?: number;
  }) => request<{ key: AgentKey; token: string }>("/agent-inbox/keys", mutation(input)),
  revokeAgentKey: (id: string) => request<{ ok: true }>(`/agent-inbox/keys/${encodeURIComponent(id)}`, mutation(undefined, "DELETE")),
  createAgentWebhook: (input: { label: string; url: string; aliasIds: string[]; events?: string[] }) =>
    request<{ webhook: AgentWebhook; secret: string }>("/agent-inbox/webhooks", mutation(input)),
  setAgentWebhookEnabled: (id: string, enabled: boolean) =>
    request<{ ok: true }>(`/agent-inbox/webhooks/${encodeURIComponent(id)}`, mutation({ enabled }, "PATCH")),
  deleteAgentWebhook: (id: string) =>
    request<{ ok: true }>(`/agent-inbox/webhooks/${encodeURIComponent(id)}`, mutation(undefined, "DELETE")),
  testAgentWebhook: (id: string) =>
    request<{ result: { ok: number; retry: number; dead: number } }>(`/agent-inbox/webhooks/${encodeURIComponent(id)}/test`, mutation()),
  approveSendRequest: (id: string) =>
    request<{ request: AgentSendRequest }>(`/agent-inbox/send-requests/${encodeURIComponent(id)}/approve`, mutation()),
  rejectSendRequest: (id: string) =>
    request<{ request: AgentSendRequest }>(`/agent-inbox/send-requests/${encodeURIComponent(id)}/reject`, mutation()),
  expireAgentNamespace: (id: string) =>
    request<{ ok: true; trashed: number }>(`/agent-inbox/namespaces/${encodeURIComponent(id)}`, mutation(undefined, "DELETE")),
  agentQuarantine: () => request<{ items: AgentQuarantineItem[] }>("/agent-inbox/quarantine"),
  releaseQuarantine: (messageId: string) =>
    request<{ ok: true }>(`/agent-inbox/quarantine/${encodeURIComponent(messageId)}/release`, mutation()),
  messageSafety: (messageId: string) =>
    request<{ verdict: MessageSafetyVerdict | null }>(`/agent-inbox/safety/${encodeURIComponent(messageId)}`),
  health: () => request<Health>("/health"),
  gatewayActivity: (passwordId: string) =>
    request<{ activity: GatewayActivity }>(`/gateway/app-passwords/${encodeURIComponent(passwordId)}/activity`),
  gatewayHealth: () => request<GatewayHealth>("/gateway/health"),
  importStatus: () => request<{ available: boolean; reason: string | null }>("/import/status"),
  importJobs: () => request<{ jobs: ImportJob[] }>("/import/jobs"),
  importJob: (id: string) => request<{ job: ImportJob }>(`/import/jobs/${encodeURIComponent(id)}`),
  createImport: (input: CreateImportInput) => request<{ job: ImportJob }>("/import/jobs", mutation(input)),
  pauseImport: (id: string) => request<{ job: ImportJob }>(`/import/jobs/${encodeURIComponent(id)}/pause`, mutation({})),
  resumeImport: (id: string, password?: string) =>
    request<{ job: ImportJob }>(`/import/jobs/${encodeURIComponent(id)}/resume`, mutation(password ? { password } : {})),
  cancelImport: (id: string) => request<{ job: ImportJob }>(`/import/jobs/${encodeURIComponent(id)}`, mutation(undefined, "DELETE")),
  gatewaySetup: () => request<GatewaySetup>("/gateway/setup"),
  gatewayPasswords: (aliasId?: string) =>
    request<{ passwords: GatewayAppPassword[] }>(`/gateway/app-passwords${qs({ aliasId })}`),
  createGatewayPassword: (input: { aliasId: string; label: string; scopes?: Array<"imap" | "smtp"> }) =>
    request<{ password: GatewayAppPassword; secret: string; setup: GatewaySetup }>("/gateway/app-passwords", mutation(input)),
  revokeGatewayPassword: (id: string) =>
    request<{ ok: true }>(`/gateway/app-passwords/${encodeURIComponent(id)}`, mutation(undefined, "DELETE")),
  gatewayAudit: (limit = 20) => request<{ events: GatewayAuthEvent[] }>(`/gateway/audit${qs({ limit: String(limit) })}`),
  opsStatus: () => request<OpsStatusSnapshot>("/ops/status"),
  dashboard: () => request<DashboardStats>("/dashboard"),

  listDomains: () => request<{ items: Domain[] }>("/domains"),
  syncDomains: () =>
    request<{ discovered: number; autoProvisioned: string[]; items: Domain[] }>(
      "/domains/sync",
      mutation(),
    ),
  /** The one button (W6): token doctor → receiving → first alias → sending → verify. */
  domainSetupRun: (zoneId: string, primaryLocal?: string) =>
    request<{ steps: Array<{ id: string; status: string; detail: string }>; ok: boolean }>(
      `/domains/${encodeURIComponent(zoneId)}/setup-run`,
      mutation({ primaryLocal }),
    ),
  domainTokenReport: (zoneId: string) =>
    request<{ checks: Array<{ capability: string; ok: boolean; permission: string }> }>(
      `/domains/${encodeURIComponent(zoneId)}/token-report`,
    ),

  /** Merge a zone's duplicate SPF records (W3): confirm + passkey, one new record. */
  mergeSpf: (zoneId: string) =>
    request<{ merged: boolean; content?: string; reason?: string }>(
      `/domains/${encodeURIComponent(zoneId)}/spf-merge`,
      mutation({ confirm: true }),
    ),

  /** Send a probe letter to a fresh alias on this domain (W4/A8). */
  sendSetupProbe: (zoneId: string) =>
    request<{ probeAddress: string; aliasId: string; sentFrom?: string; selfTest?: boolean; sentAt: string }>(
      `/domains/${encodeURIComponent(zoneId)}/probe`,
      mutation({}),
    ),
  setupProbeStatus: (zoneId: string, aliasId: string) =>
    request<OwnerProbeCheckResult>(
      `/domains/${encodeURIComponent(zoneId)}/probe?aliasId=${encodeURIComponent(aliasId)}`,
    ),
  domainDeliverability: (idOrZoneId: string) =>
    request<OwnerDomainHealResult["deliverability"]>(
      `/domains/${encodeURIComponent(idOrZoneId)}/deliverability`,
    ),
  domainHeal: (zoneId: string, opts: { allowTakeover?: boolean } = {}) =>
    request<OwnerDomainHealResult>(
      `/domains/${encodeURIComponent(zoneId)}/heal`,
      mutation(opts),
    ),

  /** The Mail Setup wizard's one-read diagnosis (W1): read-only, ordered next steps. */
  domainSetup: (zoneId: string) =>
    request<Record<string, unknown>>(`/domains/${encodeURIComponent(zoneId)}/setup`),
  createDomainEventSubscription: (zoneId: string) =>
    request<{ subscribed: boolean; subscriptionId: string | null; domain: string; queueId: string | null; alreadyExisted?: boolean }>(
      `/domains/${encodeURIComponent(zoneId)}/event-subscription`,
      mutation({}),
    ),
  domainProvisioningEvents: (zoneId: string, limit = 30) =>
    request<{ items: Array<{ id: string; step: string; status: string; detail: Record<string, unknown> | null; createdAt: string }> }>(
      `/domains/${encodeURIComponent(zoneId)}/events${qs({ limit })}`,
    ),

  /** Opt-in: Sync may itself enable mail on newly discovered zones preflight clears. */
  getAutoProvision: () => request<{ enabled: boolean }>("/domains/auto-provision"),
  setAutoProvision: (enabled: boolean) =>
    request<{ enabled: boolean }>("/domains/auto-provision", mutation({ enabled }, "PUT")),
  verifyDomains: () =>
    request<{ report: DriftReport; items: Domain[] }>("/domains/verify", mutation()),
  preflightDomains: (zoneIds: string[]) =>
    request<{ results: PreflightResult[] }>("/domains/preflight", mutation({ zoneIds })),
  /** Both takeover flags are explicit, per-request confirmations of a destructive change. */
  provisionDomains: (
    zoneIds: string[],
    flags: { allowCatchAllTakeover?: boolean; allowMxTakeover?: boolean } = {},
  ) =>
    request<{ results: ProvisionOutcome[] }>(
      "/domains/provision",
      mutation({
        zoneIds,
        allowCatchAllTakeover: flags.allowCatchAllTakeover ?? false,
        allowMxTakeover: flags.allowMxTakeover ?? false,
      }),
    ),
  retryDomain: (zoneId: string, allowCatchAllTakeover = false) =>
    request<ProvisionOutcome>(
      `/domains/${encodeURIComponent(zoneId)}/retry`,
      mutation({ allowCatchAllTakeover }),
    ),
  removeDomain: (zoneId: string) =>
    request<{ removed: boolean }>(
      `/domains/${encodeURIComponent(zoneId)}`,
      mutation(undefined, "DELETE"),
    ),
  setAuthPolicy: (zoneId: string, policy: AuthPolicy) =>
    request<{ zoneId: string; authPolicy: AuthPolicy }>(
      `/domains/${encodeURIComponent(zoneId)}/auth-policy`,
      mutation({ policy }, "PATCH"),
    ),
  patchDomain: (id: string, input: UpdateDomainMetadataInput) =>
    request<Domain>(`/domains/${encodeURIComponent(id)}`, mutation(input, "PATCH")),

  listAliases: (q?: string, view: "all" | "active" | "archived" = "active") =>
    request<{ items: Alias[] }>(`/aliases${qs({ q, view })}`),
  getAlias: (id: string) => request<AliasDetail>(`/aliases/${encodeURIComponent(id)}`),
  updateAlias: (id: string, patch: UpdateAliasInput) =>
    request<Alias>(`/aliases/${encodeURIComponent(id)}`, mutation(patch, "PATCH")),
  createAlias: (input: CreateAliasInput) => request<Alias>("/aliases", mutation(input)),
  /** Add back what an export wrote — additive only, and the answer says exactly what landed. */
  importAliases: (input: ImportAliasesInput) =>
    request<ImportAliasesResult>("/aliases/import", mutation(input)),
  enableAlias: (id: string) =>
    request<Alias>(`/aliases/${encodeURIComponent(id)}/enable`, mutation()),
  disableAlias: (id: string) =>
    request<Alias>(`/aliases/${encodeURIComponent(id)}/disable`, mutation()),
  deleteAlias: (id: string, purgeMessages: boolean) =>
    request<{ deleted: boolean; state?: string }>(
      `/aliases/${encodeURIComponent(id)}`,
      mutation({ purgeMessages }, "DELETE"),
    ),

  /**
   * Portal links for one alias. `create` is the only call that ever returns the token, so the
   * list below can show a link's whole life without being able to rebuild any of them.
   */
  listPortalLinks: (id: string) =>
    request<{ items: PortalLink[] }>(`/aliases/${encodeURIComponent(id)}/portal-links`),
  createPortalLink: (id: string, input: CreatePortalLinkInput) =>
    request<PortalLinkCreated>(`/aliases/${encodeURIComponent(id)}/portal-links`, mutation(input)),
  revokePortalLink: (id: string, grantId: string) =>
    request<{ revoked: boolean }>(
      `/aliases/${encodeURIComponent(id)}/portal-links/${encodeURIComponent(grantId)}`,
      mutation(undefined, "DELETE"),
    ),

  listMessages: (query: Partial<MessageListQuery>) =>
    request<Paginated<MessageSummary> & { nextCursor: string | null }>(`/messages${qs({ ...query })}`),
  /** One conversation: received and sent rows interleaved, oldest first. */
  thread: (id: string) =>
    request<{ id: string; items: MessageSummary[] }>(`/threads/${encodeURIComponent(id)}`),
  getMessage: (id: string, remoteImages = false) =>
    request<MessageDetail>(
      `/messages/${encodeURIComponent(id)}${qs({ remoteImages: remoteImages ? "1" : "" })}`,
    ),
  setMessageRead: (id: string, isRead: boolean) =>
    request<{ id: string; isRead: boolean }>(`/messages/${encodeURIComponent(id)}/read`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-mailvault": "1" },
      body: JSON.stringify({ isRead }),
    }),

  /** Tab and mailbox badges, counted over the whole mailbox rather than the current page. */
  messageCounters: (domainId?: string, aliasId?: string) =>
    request<MessageCounters>(`/messages/counters${qs({ domainId, aliasId })}`),
  /**
   * One action over a selection. Also how a single star toggles: a second endpoint for the
   * same flag flip would be two places to keep in step for no gain.
   */
  bulkMessages: (ids: string[], action: BulkMessageAction) =>
    request<BulkMessageResult>("/messages/bulk", mutation({ ids, action })),
  deleteMessage: (id: string) =>
    request<{ deleted: boolean; state: string }>(
      `/messages/${encodeURIComponent(id)}`,
      mutation(undefined, "DELETE"),
    ),

  /** What may be sent, and how much is left today. */
  outboxCapabilities: () => request<OutboxCapabilities>("/outbox/capabilities"),
  /** Who this mailbox has actually corresponded with, for completing an address. */
  recipients: (q: string) => request<{ items: RecipientSuggestion[] }>(`/recipients${qs({ q })}`),
  compose: (input: ComposeInput, key: string) =>
    request<SendOutcome>("/outbox", sendingMutation(input, key)),
  /** Mark everything the current list would show as unread, read (C5). */
  markAllRead: (query: { filter?: string; domainId?: string; aliasId?: string; q?: string }) =>
    request<{ changed: number }>(
      `/messages/read-all${qs(query)}`,
      mutation(),
    ),

  /** A send that waits its turn (B6 + Phase 3 365-day scheduling). */
  scheduleSend: (
    kind: "compose" | "reply" | "forward",
    input: Record<string, unknown>,
    delaySeconds?: number,
    sendAt?: string,
  ) =>
    request<{ id: string; sendAt: string; engine?: string }>(
      "/outbox/schedule",
      mutation({
        kind,
        input,
        ...(delaySeconds !== undefined ? { delaySeconds } : {}),
        ...(sendAt ? { sendAt } : {}),
      }),
    ),
  scheduledList: () => request<{ items: ScheduledSend[] }>("/scheduled"),
  cancelScheduled: (id: string) =>
    request<{ cancelled: boolean }>(`/scheduled/${encodeURIComponent(id)}/cancel`, mutation()),

  /** Quiet hours (D2): stored as minutes-from-local-midnight plus the owner's offset. */
  getQuietHours: () =>
    request<{ quietHours: { startMin: number; endMin: number; tzOffsetMin: number } | null }>(
      "/notifications/quiet-hours",
    ),
  setQuietHours: (input: { startMin: number; endMin: number; tzOffsetMin: number }) =>
    request<{ quietHours: typeof input }>("/notifications/quiet-hours", mutation(input, "PUT")),
  clearQuietHours: () =>
    request<{ quietHours: null }>("/notifications/quiet-hours", mutation(undefined, "DELETE")),

  /** Read a message in another language (C11): made on demand, never stored. */
  translateMessage: (id: string, to: "vi" | "en" | "ja") =>
    request<{ to: string; text: string; provider?: string; model?: string }>(
      `/messages/${encodeURIComponent(id)}/translate`,
      mutation({ to }),
    ),

  /** The owner's kept addresses & VIP Contacts Hub (B10 + Phase 4). */
  listContacts: (q?: string, vipOnly = false) =>
    request<{ items: Contact[] }>(`/contacts${qs({ q, vip: vipOnly ? "1" : "" })}`),
  saveContact: (input: UpsertContactInput) =>
    request<Contact>("/contacts", mutation(input)),
  updateContact: (id: string, patch: UpdateContactInput) =>
    request<Contact>(`/contacts/${encodeURIComponent(id)}`, mutation(patch, "PATCH")),
  deleteContact: (id: string) =>
    request<{ removed: boolean }>(`/contacts/${encodeURIComponent(id)}`, mutation(undefined, "DELETE")),

  // Phase 4: Canned Mail Templates & Calendar RSVP iMIP
  listTemplates: () => request<{ items: MailTemplate[] }>("/templates"),
  createTemplate: (input: CreateMailTemplateInput) =>
    request<MailTemplate>("/templates", mutation(input)),
  updateTemplate: (id: string, patch: UpdateMailTemplateInput) =>
    request<MailTemplate>(`/templates/${encodeURIComponent(id)}`, mutation(patch, "PATCH")),
  deleteTemplate: (id: string) =>
    request<{ removed: boolean }>(`/templates/${encodeURIComponent(id)}`, mutation(undefined, "DELETE")),
  rsvpCalendarInvite: (messageId: string, input: CalendarRsvpInput) =>
    request<{
      rsvp: CalendarRsvpRecord;
      sentMessageId: string | null;
      sendWarning: string | null;
      ics: string | null;
    }>(`/messages/${encodeURIComponent(messageId)}/rsvp`, mutation(input)),
  listCalendarEvents: (limit = 100) =>
    request<{ items: CalendarRsvpRecord[] }>(`/calendar/events${qs({ limit })}`),

  // Commercial Billing, BYOC Fleet Bundle Uploader & Shared Team Inbox
  billingPlans: () => request<{ plans: PlanEntitlements[] }>("/billing/plans"),
  billingStatus: () => request<WorkspaceBillingSummary>("/billing/status"),
  billingCheckout: (input: BillingCheckoutInput) =>
    request<BillingInvoice>("/billing/checkout", mutation(input)),
  billingSyncInvoice: (invoiceId: string) =>
    request<BillingInvoice>(`/billing/invoices/${encodeURIComponent(invoiceId)}/sync`, mutation({})),
  billingPortal: () => request<{ url: string }>("/billing/portal", mutation({})),
  billingCancel: () =>
    request<{ cancelledAtPeriodEnd: boolean; currentPeriodEnd: string | null }>(
      "/billing/cancel",
      mutation({}),
    ),
  fleetStatus: () =>
    request<{ node: FleetNode | null; releases: FleetRelease[]; fleetNodes: FleetNode[] }>(
      "/fleet/status",
    ),
  fleetHealth: () => request<FleetNodeHealthResult>("/saas/fleet/health"),
  fleetRotateKey: (input: Partial<FleetRotateKeyInput> = {}) =>
    request<{
      rotated: boolean;
      workerName: string;
      version: string;
      oneTimeAccessKey: string;
      node: FleetNode;
    }>("/saas/fleet/rotate-key", mutation(input)),
  fleetPublishRelease: (input: PublishFleetReleaseInput) =>
    request<FleetRelease>("/fleet/releases", mutation(input)),
  fleetDeploy: (input: Partial<FleetDeployInput>) =>
    request<{
      node: FleetNode;
      version: string;
      sha256: string;
      scriptUploaded: boolean;
      customDomainAttached: boolean;
      customDomainError: string | null;
    }>("/fleet/deploy", mutation(input)),
  fleetRollout: (input: FleetRolloutInput) =>
    request<{
      targetVersion: string;
      dryRun: boolean;
      candidates: number;
      upgraded: string[];
      failed: Array<{ workspaceId: string; error: string }>;
    }>("/fleet/rollout", mutation(input)),
  sharedInboxSummary: () =>
    request<{
      open: number;
      pending: number;
      resolved: number;
      byAssignee: Array<{ assigneeEmail: string; open: number; pending: number; resolved: number }>;
    }>("/shared-inbox/summary"),
  getMessageCollaboration: (messageId: string) =>
    request<{
      assignment: MessageAssignment | null;
      notes: MessageInternalNote[];
      viewers?: MessagePresenceViewer[];
    }>(`/messages/${encodeURIComponent(messageId)}/collaboration`),
  touchMessagePresence: (messageId: string, mode: "viewing" | "replying" = "viewing") =>
    request<{ viewers: MessagePresenceViewer[] }>(
      `/messages/${encodeURIComponent(messageId)}/presence`,
      mutation({ mode }),
    ),
  setMessageAssignment: (messageId: string, input: MessageAssignmentInput) =>
    request<MessageAssignment>(
      `/messages/${encodeURIComponent(messageId)}/assignment`,
      mutation(input, "PUT"),
    ),
  addInternalNote: (messageId: string, body: string) =>
    request<MessageInternalNote>(
      `/messages/${encodeURIComponent(messageId)}/notes`,
      mutation({ body }),
    ),
  deleteInternalNote: (messageId: string, noteId: string) =>
    request<{ removed: boolean }>(
      `/messages/${encodeURIComponent(messageId)}/notes/${encodeURIComponent(noteId)}`,
      mutation(undefined, "DELETE"),
    ),
  listAliasPermissions: (aliasId: string) =>
    request<{ items: AliasMemberPermission[] }>(
      `/aliases/${encodeURIComponent(aliasId)}/permissions`,
    ),
  upsertAliasPermission: (aliasId: string, memberEmail: string, role: AliasMemberRole) =>
    request<AliasMemberPermission>(
      `/aliases/${encodeURIComponent(aliasId)}/permissions`,
      mutation({ memberEmail, role }, "PUT"),
    ),
  deleteAliasPermission: (aliasId: string, memberEmail: string) =>
    request<{ removed: boolean }>(
      `/aliases/${encodeURIComponent(aliasId)}/permissions/${encodeURIComponent(memberEmail)}`,
      mutation(undefined, "DELETE"),
    ),
  testRuleExtract: (input: { mode: RuleExtractMode; subject: string; text: string; from?: string }) =>
    request<{ mode: RuleExtractMode; payload: Record<string, unknown> }>(
      "/rules/test-extract",
      mutation(input),
    ),
  listRuleExtractions: () =>
    request<{
      items: Array<{
        id: string;
        messageId: string;
        ruleId: string | null;
        mode: RuleExtractMode;
        payload: Record<string, unknown>;
        webhookUrl: string | null;
        webhookStatus: number | null;
        createdAt: string;
      }>;
    }>("/rules/extractions"),
  shardStatus: () =>
    request<{
      bindingAvailable: boolean;
      shard: MailboxShardInfo | null;
      d1Stats: { messageCount: number; bytesEstimated: number };
    }>("/shards/status"),
  migrateShard: () =>
    request<{ shard: MailboxShardInfo; synced: number; engine: "D1" | "DO_SQLITE" }>(
      "/shards/migrate",
      mutation({}),
    ),

  // Phase 6: JMAP (RFC 8620/8621), Domain Reputation Suite (MTA-STS, TLS-RPT, DMARC XML) & OpenPGP E2E
  listJmapTokens: () => request<{ items: JmapTokenSummary[] }>("/jmap/tokens"),
  createJmapToken: (input: Partial<CreateJmapTokenInput> & { label: string }) =>
    request<{ token: string; summary: JmapTokenSummary }>("/jmap/tokens", mutation(input)),
  revokeJmapToken: (id: string) =>
    request<{ removed: boolean }>(`/jmap/tokens/${encodeURIComponent(id)}`, mutation(undefined, "DELETE")),
  getDomainReputation: (domainId: string) =>
    request<{ policy: DomainSecurityPolicy; reports: DmarcAggregateReport[] }>(
      `/domains/${encodeURIComponent(domainId)}/reputation`,
    ),
  updateDomainReputation: (domainId: string, input: DomainSecurityPolicyInput) =>
    request<DomainSecurityPolicy>(
      `/domains/${encodeURIComponent(domainId)}/reputation`,
      mutation(input, "PUT"),
    ),
  listDmarcReports: (domain?: string) =>
    request<{ items: DmarcAggregateReport[] }>(`/dmarc/reports${qs({ domain })}`),
  importDmarcXml: (input: ImportDmarcXmlInput) =>
    request<DmarcAggregateReport>("/dmarc/reports/import", mutation(input)),
  listPgpKeys: () => request<{ items: PgpKeyRecord[] }>("/pgp/keys"),
  savePgpKey: (input: Partial<UploadPgpKeyInput> & { fingerprint: string; armoredPublicKey: string }) =>
    request<PgpKeyRecord>("/pgp/keys", mutation(input)),
  lookupPgpKey: (email: string) =>
    request<{ key: PgpKeyRecord | null }>(`/pgp/lookup${qs({ email })}`),
  deletePgpKey: (id: string) =>
    request<{ removed: boolean }>(`/pgp/keys/${encodeURIComponent(id)}`, mutation(undefined, "DELETE")),

  /** The compose-in-progress, kept in the vault (B4) so it follows the owner's devices. */
  getDraft: (id: string) =>
    request<{ draft: Draft | null }>(`/drafts/${encodeURIComponent(id)}`),
  saveDraft: (id: string, input: Omit<Draft, "id" | "createdAt" | "updatedAt">) =>
    request<Draft>(`/drafts/${encodeURIComponent(id)}`, mutation(input, "PUT")),
  deleteDraft: (id: string) =>
    request<{ deleted: boolean }>(`/drafts/${encodeURIComponent(id)}`, mutation(undefined, "DELETE")),

  /** Devices holding a push subscription (D4). The endpoint is never part of these. */
  pushDevices: () => request<{ items: PushDevice[] }>("/push/devices"),
  labelPushDevice: (id: string, label: string) =>
    request<{ id: string; label: string }>(`/push/devices/${encodeURIComponent(id)}`, mutation({ label }, "PATCH")),
  revokePushDevice: (id: string) =>
    request<{ removed: boolean }>(`/push/devices/${encodeURIComponent(id)}`, mutation(undefined, "DELETE")),

  /** Which mail may interrupt (D1). Muting never touches storage or search. */
  listNotificationPrefs: () =>
    request<{ items: NotificationPref[] }>("/notifications/prefs"),
  setNotificationPref: (input: {
    scopeType: "alias" | "sender_domain";
    scopeValue: string;
    action: "all" | "mute";
  }) => request<NotificationPref>("/notifications/prefs", mutation(input, "PUT")),
  deleteNotificationPref: (id: string) =>
    request<{ id: string }>(`/notifications/prefs/${encodeURIComponent(id)}`, mutation(undefined, "DELETE")),

  /** Hand one stored message to somebody new: an intro plus the original (B2). */
  forwardMessage: (id: string, input: ForwardInput, key: string) =>
    request<SendOutcome>(`/messages/${encodeURIComponent(id)}/forward`, sendingMutation(input, key)),

  /** A failed send, tried again as a new message in the same thread (B5). */
  resendMessage: (id: string) =>
    request<SendOutcome>(`/messages/${encodeURIComponent(id)}/resend`, mutation()),

  reply: (id: string, input: ReplyInput, key: string) =>
    request<SendOutcome>(`/messages/${encodeURIComponent(id)}/reply`, sendingMutation(input, key)),

  sendingPreview: (zoneId: string) =>
    request<SendingPreview>(`/domains/${encodeURIComponent(zoneId)}/sending`),
  refreshSending: () =>
    request<{ items: { domain: string; via: string; status: string; error?: string }[] }>(
      "/sending/refresh",
      mutation(),
    ),
  /** Every Email Sending name inside this zone, enabled or not. */
  sendingNames: (zoneId: string) =>
    request<{ items: { name: string; enabled: boolean; tag: string | null }[] }>(
      `/domains/${encodeURIComponent(zoneId)}/sending/names`,
    ),
  /** Which name this domain's mail leaves under. `null` puts it back to the domain itself. */
  setSendingVia: (zoneId: string, name: string | null) =>
    request<{ domainId: string; sendingVia: string | null; sendingStatus: string }>(
      `/domains/${encodeURIComponent(zoneId)}/sending-via`,
      mutation({ name }, "PUT"),
    ),
  enableSending: (zoneId: string, allowDmarcTakeover: boolean) =>
    request<{ domainId: string; sendingStatus: string; alreadyEnabled: boolean }>(
      `/domains/${encodeURIComponent(zoneId)}/sending`,
      mutation({ allowDmarcTakeover }),
    ),

  pushPublicKey: () => request<{ key: string | null }>("/push/public-key"),
  pushStatus: () => request<{ enabled: boolean; subscriptions: number }>("/push/status"),
  pushSubscribe: (input: { endpoint: string; p256dh: string; auth: string; userAgent?: string }) =>
    request<{ id: string }>("/push/subscribe", mutation(input)),
  pushUnsubscribe: (endpoint: string) =>
    request<{ removed: number }>("/push/unsubscribe", mutation({ endpoint })),
  pushTest: () => request<PushOutcome>("/push/test", mutation()),

  securityStatus: () => request<SecurityStatus>("/security/status"),
  passkeyOptions: () => request<PasskeyOptions>("/security/passkeys/options", mutation()),
  passkeyVerify: (input: { response: unknown; challenge: string; deviceLabel?: string }) =>
    request<{ passkey: Passkey }>("/security/passkeys/verify", mutation(input)),
  deletePasskey: (id: string) =>
    request<{ removed: boolean }>(
      `/security/passkeys/${encodeURIComponent(id)}`,
      mutation(undefined, "DELETE"),
    ),
  stepUpOptions: () => request<StepUpOptions>("/security/step-up/options", mutation()),
  stepUpVerify: (input: { response: unknown; challenge: string }) =>
    request<{ token: string; expiresAt: string; seconds: number }>(
      "/security/step-up/verify",
      mutation(input),
    ),

  listRules: () => request<{ items: Rule[] }>("/rules"),
  createRule: (input: { match: RuleMatch; action: RuleAction; enabled?: boolean }) =>
    request<Rule>("/rules", mutation(input)),
  updateRule: (id: string, patch: { match?: RuleMatch; action?: RuleAction; enabled?: boolean }) =>
    request<Rule>(`/rules/${encodeURIComponent(id)}`, mutation(patch, "PATCH")),
  deleteRule: (id: string) =>
    request<{ removed: boolean }>(
      `/rules/${encodeURIComponent(id)}`,
      mutation(undefined, "DELETE"),
    ),
  addressReuse: () => request<{ items: AddressReuse[] }>("/report/address-reuse"),

  /** Screener (Sàng lọc): first-time senders waiting for a yes or a no. */
  screener: () => request<ScreenerList>("/screener"),
  screenerDecide: (sender: string, decision: SenderDecisionValue, scope: SenderDecisionScope = "address") =>
    request<ScreenerDecideResult>("/screener/decide", mutation({ sender, decision, scope })),
  screenerUndo: (target: { id: string } | { sender: string; scope?: SenderDecisionScope }) =>
    request<ScreenerUndoResult>("/screener/undo", mutation(target)),
  screenerDecisions: () => request<{ enabled: boolean; items: SenderDecision[] }>("/screener/decisions"),
  screenerSetEnabled: (enabled: boolean) =>
    request<ScreenerSettingsResult>("/screener/settings", mutation({ enabled }, "PUT")),

  /** Alias Firewall (Tường lửa alias): who each alias is for, its leak lane, burn & replace. */
  firewallSummaries: () => request<{ items: AliasFirewallSummary[] }>("/firewall/aliases"),
  firewall: (aliasId: string) => request<AliasFirewall>(`/firewall/aliases/${encodeURIComponent(aliasId)}`),
  firewallUpdate: (aliasId: string, patch: { enabled?: boolean; madeFor?: string | null }) =>
    request<AliasFirewall>(`/firewall/aliases/${encodeURIComponent(aliasId)}`, mutation(patch, "PUT")),
  firewallDecide: (aliasId: string, domain: string, decision: "allow" | "block") =>
    request<FirewallSenderDecisionResult>(
      `/firewall/aliases/${encodeURIComponent(aliasId)}/senders`,
      mutation({ domain, decision }),
    ),
  firewallUndo: (aliasId: string, domain: string) =>
    request<FirewallSenderDecisionResult>(
      `/firewall/aliases/${encodeURIComponent(aliasId)}/senders/undo`,
      mutation({ domain }),
    ),
  firewallRemoveSender: (aliasId: string, domain: string) =>
    request<{ removed: boolean }>(
      `/firewall/aliases/${encodeURIComponent(aliasId)}/senders/remove`,
      mutation({ domain }),
    ),
  firewallBurn: (aliasId: string) =>
    request<FirewallBurnResult>(`/firewall/aliases/${encodeURIComponent(aliasId)}/burn`, mutation({})),
  firewallUnburn: (aliasId: string) =>
    request<{ restored: boolean }>(`/firewall/aliases/${encodeURIComponent(aliasId)}/unburn`, mutation({})),
  firewallBreaches: (aliasId: string) =>
    request<FirewallBreachCheck>(`/firewall/aliases/${encodeURIComponent(aliasId)}/breaches`),

  semanticStatus: () => request<SemanticStatus>("/semantic"),
  semanticSet: (enabled: boolean) =>
    request<{ enabled: boolean; indexed: number; total: number; purged: number }>(
      "/semantic",
      mutation({ enabled }),
    ),
  semanticBackfill: () =>
    request<{ indexed: number; remaining: number }>("/semantic/backfill", mutation()),

  // Commercial SaaS Auth, Workspace RBAC & BYOC Sovereign Cloud
  saasSession: () => request<SaasSessionView>("/saas/session"),
  saasRegister: (input: SaasRegisterInput) =>
    request<{
      user: { id: string; email: string; displayName: string | null };
      workspace: { id: string; slug: string; name: string };
      expiresAt: string;
      verificationEmailSent?: boolean;
    }>("/saas/auth/register", mutation(input)),
  saasLogin: (input: SaasLoginInput) =>
    request<{
      user: { id: string; email: string; displayName: string | null };
      workspace: { id: string; slug: string; name: string };
      expiresAt: string;
    }>("/saas/auth/login", mutation(input)),
  saasLogout: () => request<{ ok: boolean }>("/saas/auth/logout", mutation()),
  /** MailVault Temp claim link (`/register?src=temp&claim=…`): verifies a signed name suggestion. */
  tempClaim: (ticket: string) =>
    request<{ enabled: boolean; valid?: boolean; local?: string; locale?: "vi" | "en" | "ja"; expiresAt?: number }>(
      "/saas/temp-claim",
      mutation({ ticket }),
    ),
  saasForgotPassword: (email: string, lang?: "en" | "vi") =>
    request<{ ok: boolean }>("/saas/auth/forgot-password", mutation(lang ? { email, lang } : { email })),
  saasResetPassword: (token: string, newPassword: string) =>
    request<{ ok: boolean }>("/saas/auth/reset-password", mutation({ token, newPassword })),
  saasVerifyEmail: (token: string) =>
    request<{ verified: boolean }>("/saas/auth/verify-email", mutation({ token })),
  saasResendVerification: () =>
    request<{ sent: boolean; alreadyVerified?: boolean; cooldown?: boolean }>(
      "/saas/auth/resend-verification",
      mutation({}),
    ),
  saasChangePassword: (input: { currentPassword?: string; newPassword: string }) =>
    request<{ ok: boolean }>("/saas/auth/change-password", mutation(input)),
  saasListSessions: () => request<{ items: SaasSessionItem[] }>("/saas/sessions"),
  saasRevokeSession: (sessionId: string) =>
    request<{ revoked: boolean }>(`/saas/sessions/${encodeURIComponent(sessionId)}`, mutation(undefined, "DELETE")),
  workspaceMembers: () =>
    request<{
      workspace: { id: string; name: string; role: WorkspaceRole };
      items: Array<{
        userId: string;
        email: string;
        displayName: string | null;
        role: WorkspaceRole;
        createdAt: string;
      }>;
      invitations?: WorkspaceInvitationView[];
      seats?: { members: number; pendingInvites: number; used: number; limit: number };
    }>("/saas/workspace/members"),
  inviteWorkspaceMember: (input: WorkspaceInviteMemberInput) =>
    request<WorkspaceInvitationView & { emailSent?: boolean; inviteUrl?: string }>(
      "/saas/workspace/members",
      mutation(input),
    ),
  previewWorkspaceInvitation: (token: string) =>
    request<WorkspaceInvitationPreview>(`/saas/workspace/invitations/preview${qs({ token })}`),
  resendWorkspaceInvitation: (invitationId: string, lang?: "en" | "vi") =>
    request<{
      id: string;
      email: string;
      displayName: string | null;
      role: "admin" | "member";
      status: string;
      expiresAt: string;
      emailSent: boolean;
      inviteUrl: string;
    }>(
      `/saas/workspace/invitations/${encodeURIComponent(invitationId)}/resend`,
      mutation(lang ? { lang } : {}),
    ),
  revokeWorkspaceInvitation: (invitationId: string) =>
    request<{ revoked: boolean }>(
      `/saas/workspace/invitations/${encodeURIComponent(invitationId)}`,
      mutation(undefined, "DELETE"),
    ),
  acceptWorkspaceInvitation: (input: { token: string; password?: string; displayName?: string }) =>
    request<{
      accepted: boolean;
      workspaceId: string;
      role: WorkspaceRole;
      user: { id: string; email: string; displayName: string | null; emailVerified: boolean };
    }>("/saas/workspace/invitations/accept", mutation(input)),
  updateWorkspaceMemberRole: (userId: string, role: WorkspaceRole) =>
    request<{ updated: boolean; role: WorkspaceRole }>(
      `/saas/workspace/members/${encodeURIComponent(userId)}`,
      mutation({ role }, "PATCH"),
    ),
  removeWorkspaceMember: (userId: string) =>
    request<{ removed: boolean }>(
      `/saas/workspace/members/${encodeURIComponent(userId)}`,
      mutation(undefined, "DELETE"),
    ),
  cloudflareGuide: (lang?: string) =>
    request<ByocTokenGuide>(`/saas/cloudflare/guide${qs({ lang })}`),
  cloudflareOAuthStartUrl: (returnTo = "/onboarding") =>
    `/api/saas/cloudflare/oauth/start${qs({ next: returnTo })}`,
  cloudflareStatus: () => request<ByocConnectionSummary>("/saas/cloudflare/status"),
  cloudflareConnect: (input: ByocConnectInput) =>
    request<ByocConnectionSummary>("/saas/cloudflare/connect", mutation(input)),
  cloudflareDisconnect: () =>
    request<{ removed: boolean }>("/saas/cloudflare/connect", mutation(undefined, "DELETE")),
  cloudflareSelectAccount: (accountId: string) =>
    request<ByocConnectionSummary>("/saas/cloudflare/select-account", mutation({ accountId })),
  cloudflarePreflight: (input: ByocPreflightInput) =>
    request<ByocPreflightResult>("/saas/cloudflare/preflight", mutation(input)),
  cloudflareCreateZone: (input: ByocCreateZoneInput) =>
    request<ByocCreateZoneResult>("/saas/cloudflare/zones", mutation(input)),
  cloudflareCheckZoneActivation: (zoneId: string, input: { apiToken?: string } = {}) =>
    request<{ id: string; status: string; checked: boolean; message?: string }>(
      `/saas/cloudflare/zones/${encodeURIComponent(zoneId)}/check`,
      mutation(input),
    ),
  cloudflareAddRoutingAddress: (input: ByocRoutingAddressInput) =>
    request<{ email: string; verified: boolean; created: boolean }>(
      "/saas/cloudflare/routing-addresses",
      mutation(input),
    ),
  cloudflareDomains: () =>
    request<{ items: ByocDomainSummary[] }>("/saas/cloudflare/domains"),
  cloudflareEvents: (limit = 30) =>
    request<{ items: ByocProvisioningEventView[] }>(`/saas/cloudflare/events${qs({ limit })}`),
  cloudflareProvision: (input: ByocProvisionInput) =>
    request<{
      deploymentId: string;
      accountId: string;
      status: "SUCCEEDED" | "PARTIAL" | "FAILED";
      steps: ByocProvisionStep[];
      resources: Record<string, unknown>;
    }>("/saas/cloudflare/provision", mutation(input)),
  cloudflareExpressSetup: (input: Partial<ByocExpressSetupInput>) =>
    request<ByocExpressSetupResult>("/saas/cloudflare/express-setup", mutation(input)),
  cloudflareGetDeployment: (deploymentId: string) =>
    request<ByocDeploymentView>(`/saas/cloudflare/deployments/${encodeURIComponent(deploymentId)}`),
  cloudflareRunDeploymentStep: (deploymentId: string, input: ByocStepInput = {}) =>
    request<ByocDeploymentView & { done: boolean; result?: ByocExpressSetupResult }>(
      `/saas/cloudflare/deployments/${encodeURIComponent(deploymentId)}/step`,
      mutation(input),
    ),
  cloudflareSendProbe: (input?: string | ByocProbeInput) =>
    request<ByocProbeResult>(
      "/saas/cloudflare/probe",
      mutation(typeof input === "string" ? { to: input } : (input ?? {})),
    ),
  cloudflareCheckProbe: (probeId: string, opts: { cleanup?: boolean } = {}) =>
    request<ByocProbeResult>(
      `/saas/cloudflare/probe/${encodeURIComponent(probeId)}${qs({ cleanup: opts.cleanup ? "1" : undefined })}`,
    ),
  cloudflareDomainDeliverability: (zoneId: string) =>
    request<ByocDeliverabilityResult>(
      `/saas/cloudflare/domains/${encodeURIComponent(zoneId)}/deliverability`,
    ),
  cloudflareHealDomain: (zoneId: string, opts: { allowTakeover?: boolean } = {}) =>
    request<ByocHealResult>(
      `/saas/cloudflare/domains/${encodeURIComponent(zoneId)}/heal`,
      mutation(opts),
    ),
  listWorkspaces: () =>
    request<{ items: WorkspaceListItem[]; activeWorkspaceId: string }>("/saas/workspaces"),
  switchWorkspace: (id: string) =>
    request<SaasSessionView>(`/saas/workspaces/${encodeURIComponent(id)}/switch`, mutation({})),
  patchByocDomain: (id: string, input: ByocPatchDomainInput) =>
    request<{ domain: ByocDomainSummary }>(
      `/saas/cloudflare/domains/${encodeURIComponent(id)}`,
      mutation(input, "PATCH"),
    ),
  deleteByocDomain: (id: string) =>
    request<{ removed: true; id: string; name: string }>(
      `/saas/cloudflare/domains/${encodeURIComponent(id)}`,
      mutation(undefined, "DELETE"),
    ),
  // Live Sovereign BYOC Mailbox (queries customer's own Cloudflare D1 / Worker)
  byocListMessages: (
    opts: {
      folder?: string;
      q?: string;
      limit?: number;
      cursor?: string;
      domain?: string;
      alias?: string;
      threaded?: boolean;
    } = {},
  ) =>
    request<{
      items: ByocMailboxMessage[];
      nextCursor: string | null;
      counts: ByocMailboxCounts;
      mailboxes: ByocMailboxDomainStat[];
      aliasCounts: ByocAliasCount[];
      meta: {
        primaryDomain: string | null;
        primaryAlias: string | null;
        customDomain: string | null;
        workersDevUrl: string | null;
        nodeUrl: string | null;
        domains: string[];
        canSend: boolean;
      };
    }>(
      `/saas/mailbox/messages${qs({
        folder: opts.folder,
        q: opts.q,
        limit: opts.limit,
        cursor: opts.cursor,
        domain: opts.domain,
        alias: opts.alias,
        threaded: opts.threaded ? "1" : undefined,
      })}`,
    ),
  byocCounters: (opts: { domain?: string; alias?: string } = {}) =>
    request<{
      counts: ByocMailboxCounts;
      mailboxes: ByocMailboxDomainStat[];
      aliasCounts: ByocAliasCount[];
    }>(`/saas/mailbox/counters${qs(opts)}`),
  byocMarkAllRead: (input: Partial<ByocMarkAllReadInput> = {}) =>
    request<{ affected: number }>("/saas/mailbox/mark-all-read", mutation(input)),
  byocCorrespondents: (q?: string, limit?: number) =>
    request<{ items: ByocCorrespondent[] }>(`/saas/mailbox/correspondents${qs({ q, limit })}`),
  byocGetMessage: (id: string, opts: { remoteImages?: boolean } = {}) =>
    request<ByocMailboxMessage>(
      `/saas/mailbox/messages/${encodeURIComponent(id)}${opts.remoteImages ? "?remoteImages=1" : ""}`,
    ),
  byocPatchMessage: (id: string, patch: ByocPatchMessageInput) =>
    request<{ updated: boolean }>(
      `/saas/mailbox/messages/${encodeURIComponent(id)}`,
      mutation(patch, "PATCH"),
    ),
  byocDeleteMessage: (id: string) =>
    request<{ deleted: boolean }>(
      `/saas/mailbox/messages/${encodeURIComponent(id)}`,
      mutation(undefined, "DELETE"),
    ),
  byocBulkMessages: (input: ByocBulkMessagesInput) =>
    request<{ action: ByocBulkMessagesInput["action"]; affected: number }>(
      "/saas/mailbox/bulk",
      mutation(input),
    ),
  byocEmptyTrash: () =>
    request<{ deleted: number }>("/saas/mailbox/empty-trash", mutation({})),
  byocSendEmail: (input: ByocSendEmailInput) =>
    request<{ id: string; messageId: string | null; sent: boolean }>(
      "/saas/mailbox/send",
      mutation(input),
    ),
  byocRawMessageHref: (id: string) =>
    `/api/saas/mailbox/messages/${encodeURIComponent(id)}/raw`,
  byocAttachmentHref: (id: string, attId: string) =>
    `/api/saas/mailbox/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attId)}`,
  byocAttachmentInlineHref: (id: string, attId: string) =>
    `/api/saas/mailbox/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attId)}?inline=1`,
  byocSummarizeMessage: (id: string, lang: "vi" | "en" | "ja" = "vi") =>
    request<AiGenerationOutcome<{ summary: string; keyPoints: string[]; actionItems: string[] }>>(
      `/saas/mailbox/messages/${encodeURIComponent(id)}/summarize?lang=${lang}`,
      mutation({}),
    ),
  byocSmartReply: (
    id: string,
    input: { lang?: "vi" | "en" | "ja"; instruction?: string } = {},
  ) =>
    request<AiGenerationOutcome<{ replies: SmartReplyOption[] }>>(
      `/saas/mailbox/messages/${encodeURIComponent(id)}/smart-reply`,
      mutation(input),
    ),
  byocAnalyze: (id: string) =>
    request<{ decision: MessageAiDecision; persisted: boolean }>(
      `/saas/mailbox/messages/${encodeURIComponent(id)}/analyze`,
      mutation({}),
    ),
  byocGetAssignment: (id: string) =>
    request<{ assignment: ByocAssignment | null }>(
      `/saas/mailbox/messages/${encodeURIComponent(id)}/assignment`,
    ),
  byocSetAssignment: (
    id: string,
    input: { assigneeEmail?: string | null; status?: ByocAssignment["status"] },
  ) =>
    request<{ assignment: ByocAssignment }>(
      `/saas/mailbox/messages/${encodeURIComponent(id)}/assignment`,
      mutation(input, "PUT"),
    ),
  byocListNotes: (id: string) =>
    request<{ items: ByocInternalNote[] }>(
      `/saas/mailbox/messages/${encodeURIComponent(id)}/notes`,
    ),
  byocAddNote: (id: string, body: string) =>
    request<{ note: ByocInternalNote }>(
      `/saas/mailbox/messages/${encodeURIComponent(id)}/notes`,
      mutation({ body }),
    ),
  byocDeleteNote: (id: string, noteId: string) =>
    request<{ deleted: true; id: string }>(
      `/saas/mailbox/messages/${encodeURIComponent(id)}/notes/${encodeURIComponent(noteId)}`,
      mutation(undefined, "DELETE"),
    ),
  byocListAliases: () =>
    request<{ items: ByocMailboxAlias[]; primaryDomain: string | null; domains: string[] }>(
      "/saas/mailbox/aliases",
    ),
  byocCreateAlias: (input: ByocCreateAliasInput) =>
    request<ByocMailboxAlias>("/saas/mailbox/aliases", mutation(input)),
  byocPatchAlias: (address: string, patch: ByocPatchAliasInput) =>
    request<{ updated: boolean }>(
      `/saas/mailbox/aliases/${encodeURIComponent(address)}`,
      mutation(patch, "PATCH"),
    ),
  byocDeleteAlias: (address: string) =>
    request<{ deleted: boolean }>(
      `/saas/mailbox/aliases/${encodeURIComponent(address)}`,
      mutation(undefined, "DELETE"),
    ),
  byocSendTestEmail: (to?: string) =>
    request<{ sent: boolean; to: string }>("/saas/mailbox/test-email", mutation(to ? { to } : {})),
  cloudflareDeployments: () =>
    request<{
      items: Array<{
        id: string;
        cfAccountId: string;
        targetDomain: string | null;
        status: string;
        steps: ByocProvisionStep[];
        resources: Record<string, unknown>;
        startedAt: string;
        finishedAt: string | null;
      }>;
    }>("/saas/cloudflare/deployments"),

  // Dual-Brain AI: System 1 (TypeSafe AI Jev) + System 2 (FPT AI Factory + Cloudflare Workers AI)
  aiStatus: () => request<AiConfigStatus>("/ai/status"),
  updateAiConfig: (input: UpdateAiConfigInput) =>
    request<AiConfigStatus>("/ai/config", mutation(input, "PUT")),
  testAiEngines: () =>
    request<{
      workersAi: { ok: boolean; configured: boolean; model: string; latencyMs: number; detail: string };
      fptFactory: { ok: boolean; configured: boolean; model: string; latencyMs: number; detail: string };
      typesafeJev: { ok: boolean; configured: boolean; model: string; latencyMs: number; detail: string };
    }>("/ai/test", mutation()),
  analyzeMessage: (id: string) =>
    request<{ messageId: string; decision: MessageAiDecision }>(
      `/messages/${encodeURIComponent(id)}/analyze`,
      mutation({}),
    ),
  summarizeMessage: (id: string, input?: Partial<SummarizeRequest>) =>
    request<AiGenerationOutcome<{ summary: string; keyPoints: string[]; actionItems: string[] }>>(
      `/messages/${encodeURIComponent(id)}/summarize`,
      mutation(input ?? {}),
    ),
  smartReplyMessage: (id: string, input?: Partial<SmartReplyRequest>) =>
    request<AiGenerationOutcome<{ replies: SmartReplyOption[] }>>(
      `/messages/${encodeURIComponent(id)}/smart-reply`,
      mutation(input ?? {}),
    ),

  // Phase 2: Binary R2 Streaming Attachment Upload & Server-side RFC 8058 One-Click Unsubscribe
  stageAttachment: (
    file: Blob,
    meta: { filename: string; contentType: string; inline?: boolean; cidToken?: string },
  ) =>
    request<StagedAttachmentSummary>("/attachments/stage", {
      method: "PUT",
      headers: {
        "x-mailvault": "1",
        "content-type": meta.contentType || "application/octet-stream",
        "x-attachment-filename": encodeURIComponent(meta.filename),
        "x-attachment-type": meta.contentType || "application/octet-stream",
        ...(meta.inline ? { "x-attachment-inline": "1" } : {}),
        ...(meta.cidToken ? { "x-attachment-cid": meta.cidToken } : {}),
      },
      body: file,
    }),
  deleteStagedAttachment: (id: string) =>
    request<{ removed: boolean }>(
      `/attachments/stage/${encodeURIComponent(id)}`,
      mutation(undefined, "DELETE"),
    ),
  oneClickUnsubscribe: (messageId: string) =>
    request<UnsubscribeOutcome>(
      `/messages/${encodeURIComponent(messageId)}/unsubscribe`,
      mutation({}),
    ),

  // Phase 3: Multi-Labels, 30-Day Trash, Spam/Quarantine, Snooze, Follow-up Nudges & Delta Sync
  listLabels: () => request<{ items: Label[] }>("/labels"),
  createLabel: (input: CreateLabelInput) => request<Label>("/labels", mutation(input)),
  updateLabel: (id: string, patch: UpdateLabelInput) =>
    request<Label>(`/labels/${encodeURIComponent(id)}`, mutation(patch, "PATCH")),
  deleteLabel: (id: string) =>
    request<{ removed: boolean }>(`/labels/${encodeURIComponent(id)}`, mutation(undefined, "DELETE")),
  patchMessageLabels: (messageId: string, patch: Partial<MessageLabelsPatch>) =>
    request<{ messageId: string; labels: LabelTag[] }>(
      `/messages/${encodeURIComponent(messageId)}/labels`,
      mutation({ addLabelIds: patch.addLabelIds ?? [], removeLabelIds: patch.removeLabelIds ?? [] }, "PUT"),
    ),
  bulkModifyLabel: (messageIds: string[], labelId: string, action: "add" | "remove") =>
    request<{ labelId: string; action: "add" | "remove"; affected: number }>(
      "/messages/bulk/labels",
      mutation({ messageIds, labelId, action }),
    ),
  trashMessage: (id: string) =>
    request<{ id: string; trashed: boolean; affected: number }>(
      `/messages/${encodeURIComponent(id)}/trash`,
      mutation({}),
    ),
  restoreMessage: (id: string) =>
    request<{ id: string; restored: boolean; affected: number }>(
      `/messages/${encodeURIComponent(id)}/restore`,
      mutation({}),
    ),
  emptyTrash: () => request<{ removed: number }>("/messages/trash/empty", mutation({})),
  markSpam: (id: string, isSpam = true) =>
    request<{ id: string; isSpam: boolean; affected: number }>(
      `/messages/${encodeURIComponent(id)}/spam`,
      mutation({ isSpam }),
    ),
  snoozeMessage: (id: string, until: string) =>
    request<{ id: string; snoozedUntil: string }>(
      `/messages/${encodeURIComponent(id)}/snooze`,
      mutation({ until }),
    ),
  unsnoozeMessage: (id: string) =>
    request<{ id: string; unsnoozed: boolean }>(
      `/messages/${encodeURIComponent(id)}/snooze`,
      mutation(undefined, "DELETE"),
    ),
  listNudges: (opts?: { minHours?: number; sentDays?: number; limit?: number }) =>
    request<{
      items: Array<{
        message: MessageSummary;
        reason: FollowUpNudgeReason;
        confidence: number;
        ageHours: number;
      }>;
    }>(`/messages/nudges${qs(opts ?? {})}`),
  dismissNudge: (id: string) =>
    request<{ id: string; dismissed: boolean }>(
      `/messages/${encodeURIComponent(id)}/nudge/dismiss`,
      mutation({}),
    ),
  deltaSync: (sinceSeq = 0, limit = 100) =>
    request<{
      currentSeq: number;
      nextSeq: number;
      hasMore: boolean;
      messages: MessageSummary[];
      deletedMessageIds: string[];
      threads: ThreadSummary[];
      deletedThreadIds: string[];
      labels: Label[];
      deletedLabelIds: string[];
    }>(`/sync/delta${qs({ sinceSeq, limit })}`),
  listThreads: (limit = 50, offset = 0) =>
    request<Paginated<ThreadSummary>>(`/threads${qs({ limit, offset })}`),
  // M4 — receipts & subscriptions ledger + daily briefing.
  ledger: (month?: string) =>
    request<LedgerOverview>(`/ledger${qs({ month, tz: String(-new Date().getTimezoneOffset()) })}`),
  ledgerEntryPatch: (
    id: string,
    patch: { dismiss?: true; amountMinor?: number | null; currency?: string | null; merchant?: string },
  ) => request<{ ok: boolean }>(`/ledger/entries/${encodeURIComponent(id)}`, mutation(patch, "PATCH")),
  ledgerSubscriptionStatus: (id: string, status: LedgerSubscriptionStatus) =>
    request<LedgerSubscriptionView>(`/ledger/subscriptions/${encodeURIComponent(id)}`, mutation({ status }, "PATCH")),
  ledgerCancel: (id: string, burnAlias: boolean) =>
    request<{ subscription: LedgerSubscriptionView; aliasBurned: boolean; sharedWith: number }>(
      `/ledger/subscriptions/${encodeURIComponent(id)}/cancel`,
      mutation({ burnAlias, tz: -new Date().getTimezoneOffset() }),
    ),
  briefing: () => request<{ settings: BriefingSettings; digest: BriefingDigest | null }>("/briefing"),
  briefingGenerate: () =>
    request<{ settings: BriefingSettings; digest: BriefingDigest }>("/briefing/generate", mutation({})),
  briefingSeen: () => request<{ ok: boolean }>("/briefing/seen", mutation({})),
  briefingSettings: () => request<BriefingSettings>("/briefing/settings"),
  briefingSettingsSave: (input: BriefingSettings) =>
    request<BriefingSettings>("/briefing/settings", mutation(input, "PUT")),
};

/** What the server says about its own ability to send, and today's budget. */
export interface OutboxCapabilities {
  canCompose: boolean;
  bindingMissing: boolean;
  limit: number;
  sent: number;
  remaining: number;
  maxRecipients: number;
  domains: {
    domainId: string;
    name: string;
    mailStatus: string;
    sendingStatus: string;
    sendingVia: string | null;
    canSend: boolean;
  }[];
}

export interface SemanticStatus {
  enabled: boolean;
  indexed: number;
  total: number;
  model: string;
  dimensions: number;
  available: boolean;
}

export interface OpsBudgetMetric {
  used: number;
  limit: number;
  unit: string;
  pct: number;
  status: "ok" | "warn" | "critical";
}

export interface OpsStatusSnapshot {
  ok: boolean;
  version: string;
  time: string;
  checks: {
    d1: { status: "ok" | "error"; latencyMs: number };
    r2: { status: "ok" | "error"; latencyMs: number };
  };
  readiness: {
    cloudflareTokenConfigured: boolean;
    emailSendingBound: boolean;
    ingestQueueBound: boolean;
    schedulerQueueBound: boolean;
    analyticsBound: boolean;
    aiBound: boolean;
    vectorizeBound: boolean;
    googleOAuthConfigured: boolean;
    cloudflareOAuthConfigured: boolean;
    dodoBillingConfigured: boolean;
    sepayBillingConfigured: boolean;
    emailWebhookConfigured: boolean;
    opsAlertWebhookConfigured: boolean;
    encryptionKeyConfigured: boolean;
  };
  delivery: {
    last24h: {
      total: number;
      delivered: number;
      bounced: number;
      complained: number;
      failed: number;
      deliveryRatePct: number;
      bounceRatePct: number;
      activeSuppressions: number;
    };
    last7d: {
      total: number;
      delivered: number;
      bounced: number;
      complained: number;
      failed: number;
      deliveryRatePct: number;
      bounceRatePct: number;
      activeSuppressions: number;
    };
  } | null;
  backlog: {
    waitingScheduled: number;
    overdueScheduled: number;
    pendingDeletions: number;
    failedDeletions: number;
    stuckInboundStaging: number;
    stuckOutboundStaging: number;
    unknownOutbound: number;
  } | null;
  costGuardrails: {
    status: "ok" | "warn" | "critical";
    warnPct: number;
    critPct: number;
    estimatedMonthlyBaseUsd: number;
    estimatedR2OverageUsd: number;
    dailySends: OpsBudgetMetric;
    r2StorageGb: OpsBudgetMetric;
    d1TotalRows: OpsBudgetMetric;
    rowCounts: {
      messages: number;
      attachments: number;
      users: number;
      userSessions: number;
      aliases: number;
      domains: number;
    };
  } | null;
  alertStreaks: unknown;
}

/** Authenticated, same-origin download URL for an attachment (never a public URL). */
export function attachmentHref(messageId: string, attachmentId: string): string {
  return `${BASE}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

/** The original .eml as it arrived — same authenticated download path as attachments. */
export function rawMessageHref(id: string): string {
  return `${BASE}/messages/${encodeURIComponent(id)}/raw`;
}

/** Same-origin sanitized BIMI SVG brand logo proxy for TRUSTED senders. */
export function bimiLogoHref(messageId: string): string {
  return `${BASE}/messages/${encodeURIComponent(messageId)}/bimi-logo`;
}

/** The address book as a file; a navigation, not a fetch, so the browser saves it. */
export const ALIASES_EXPORT_HREF = `${BASE}/aliases/export`;
