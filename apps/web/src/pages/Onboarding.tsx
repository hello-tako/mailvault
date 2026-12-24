import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ByocConnectionSummary,
  ByocCreateZoneResult,
  ByocDeliverabilityResult,
  ByocDiscoveredZoneSummary,
  ByocExpressSetupResult,
  ByocPreflightResult,
  ByocProbeResult,
  ByocProvisionStep,
  ByocStorageMode,
} from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { t, useLang, type Lang } from "../lib/i18n";
import { Link, navigate, useRoute } from "../lib/router";
import { useAsync } from "../lib/useAsync";
import {
  IconCheckCircle,
  IconCloud,
  IconEye,
  IconEyeOff,
  IconGlobe,
  IconKey,
  IconLock,
  IconRefresh,
  IconSent,
  IconShieldAlert,
  IconShieldCheck,
  IconSparkles,
} from "../components/Icons";
import { CopyButton, EntitlementErrorBanner, ErrorBanner, Loading } from "../components/ui";

type WizardStep = 1 | 2 | 3 | 4;
type TokenScope = "user" | "account";
type TokenPreset = "free" | "full";

const REQUIRED_CAPS = new Set(["account", "zones", "d1", "workers", "dns", "email_routing"]);
const PROBE_INTERVAL_MS = 2500;
const PROBE_TIMEOUT_MS = 60_000;
const MAX_DEPLOY_LOOP = 40;
const DEFAULT_CF_TOKENS_URL = "https://dash.cloudflare.com/profile/api-tokens";

function pick(activeLang: Lang, enText: string, viText: string): string {
  return activeLang === "vi" ? viText : enText;
}

function isSafeHttpUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

function resolveCfOAuthError(raw: string | null, activeLang: Lang): string | null {
  if (!raw) return null;
  const code = raw.trim().toLowerCase();
  if (!code) return null;
  if (code === "access_denied" || code === "oauth_denied" || code === "cancelled" || code === "canceled") {
    return pick(
      activeLang,
      "Cloudflare authorization was cancelled. Try again or paste an API token below.",
      "Đã hủy ủy quyền Cloudflare. Hãy thử lại hoặc dán API token bên dưới.",
    );
  }
  if (code === "invalid_state" || code === "state_mismatch" || code === "expired_state") {
    return pick(
      activeLang,
      "Cloudflare authorization expired or could not be verified. Please start again.",
      "Phiên ủy quyền Cloudflare đã hết hạn hoặc không xác minh được. Vui lòng thử lại.",
    );
  }
  if (code === "not_configured" || code === "oauth_disabled" || code === "oauth_not_configured") {
    return pick(
      activeLang,
      "Cloudflare 1-click sign-in is not configured on this server. Paste an API token instead.",
      "Đăng nhập Cloudflare 1 chạm chưa được cấu hình trên máy chủ này. Vui lòng dán API token.",
    );
  }
  if (code === "unauthorized" || code === "forbidden") {
    return pick(
      activeLang,
      "You do not have permission to connect a Cloudflare account to this workspace.",
      "Bạn không có quyền kết nối tài khoản Cloudflare cho không gian làm việc này.",
    );
  }
  if (code === "rate_limited") {
    return pick(
      activeLang,
      "Too many Cloudflare connection attempts. Please wait a moment and try again.",
      "Quá nhiều lần thử kết nối Cloudflare. Vui lòng đợi một lát rồi thử lại.",
    );
  }
  if (code === "missing_permissions" || code === "insufficient_permissions") {
    return pick(
      activeLang,
      "The authorized Cloudflare account is missing required permissions. Use the pre-filled API token template below.",
      "Tài khoản Cloudflare vừa ủy quyền thiếu quyền bắt buộc. Hãy dùng mẫu API token điền sẵn bên dưới.",
    );
  }
  if (code === "no_account" || code === "no_accounts") {
    return pick(
      activeLang,
      "No Cloudflare account was returned for that authorization.",
      "Không tìm thấy tài khoản Cloudflare nào từ phiên ủy quyền đó.",
    );
  }
  // Never echo arbitrary query parameter text verbatim.
  return pick(
    activeLang,
    "Cloudflare authorization could not be completed. Please try again or paste an API token.",
    "Không thể hoàn tất ủy quyền Cloudflare. Vui lòng thử lại hoặc dán API token.",
  );
}

function collectMissingRequired(summary: ByocConnectionSummary | null): string[] {
  if (!summary) return [];
  const out = new Set<string>();
  for (const item of summary.missingRequired ?? []) {
    const clean = item.trim();
    if (clean) out.add(clean);
  }
  for (const cap of summary.capabilities ?? []) {
    const isReq = cap.required ?? REQUIRED_CAPS.has(cap.capability);
    if (isReq && !cap.ok) {
      out.add(cap.permission || cap.capability);
    }
  }
  return Array.from(out);
}

function stepPillClass(status: ByocProvisionStep["status"]): string {
  if (status === "failed") return "error";
  if (status === "blocked") return "conflict";
  if (status === "running") return "accent";
  if (status === "pending" || status === "skipped") return "neutral";
  return "ready";
}

function isStepDone(status: ByocProvisionStep["status"]): boolean {
  return status === "ok" || status === "created" || status === "existing";
}

function isStepBad(status: ByocProvisionStep["status"]): boolean {
  return status === "failed" || status === "blocked";
}

function isMissingPermStep(st: ByocProvisionStep): boolean {
  return (
    st.errorCode === "MISSING_PERMISSION" ||
    st.remediation?.action === "update_token" ||
    /\b403\b|permission|missing.*scope|unauthorized/i.test(st.detail)
  );
}

function isTakeoverStep(st: ByocProvisionStep): boolean {
  return (
    st.errorCode === "MX_CONFLICT" ||
    st.errorCode === "DMARC_CONFLICT" ||
    Boolean(st.remediation?.takeoverField) ||
    /MX_CONFLICT|CATCHALL_CONFLICT|DMARC_CONFLICT|CUSTOM_DOMAIN_CONFLICT|takeover|existing MX|catch-all/i.test(
      `${st.errorCode ?? ""} ${st.detail}`,
    )
  );
}

function authPillTone(status: string | null | undefined): string {
  const val = (status ?? "").trim().toLowerCase();
  if (val === "pass" || val === "bestguesspass" || val === "trusted") return "ready";
  if (val === "fail" || val === "permerror" || val === "spoofed") return "error";
  if (val === "softfail" || val === "temperror" || val === "warn") return "conflict";
  return "neutral";
}

function tlsPillTone(status: string | null | undefined): { cls: string; key: string } {
  const val = (status ?? "").trim().toUpperCase();
  if (val === "ACTIVE") return { cls: "ready", key: "onboard.tlsActive" };
  if (val === "PROVISIONING") return { cls: "conflict", key: "onboard.tlsProvisioning" };
  return { cls: "neutral", key: "onboard.tlsUnconfigured" };
}

function sanitizeSubdomain(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "")
      .replace(/^-+|-+$/g, "") || "mail"
  );
}

function extractAccessKey(
  resultKey?: string | null,
  resources?: Record<string, unknown> | null,
): string | null {
  if (typeof resultKey === "string" && resultKey.trim().length > 0) return resultKey;
  const raw = resources?.oneTimeAccessKey;
  if (typeof raw === "string" && raw.trim().length > 0) return raw;
  return null;
}

/**
 * 4-Step Isolated BYOC Onboarding Wizard (v3).
 * Step 1: Connect Cloudflare (OAuth, pre-filled API token templates, token check, account picker).
 * Step 2: Pick or add domain & inspect real DNS / Email Sending preflight diff.
 * Step 3: Real resumable step-by-step Cloudflare deployment with per-step retry.
 * Step 4: Honest completion (PARTIAL vs SUCCEEDED), URLs, one-time access key, and live probe.
 */
export function Onboarding({ onComplete }: { onComplete?: () => void | Promise<unknown> }) {
  const activeLang = useLang();
  const { path, query } = useRoute();
  const tr = useCallback((enText: string, viText: string) => pick(activeLang, enText, viText), [activeLang]);

  const mountedRef = useRef(true);
  const probeTimerRef = useRef<number | null>(null);
  const probeInFlightRef = useRef(false);
  const storageModeTouchedRef = useRef(false);
  const deepLinkAppliedRef = useRef(false);
  const resumeCheckedRef = useRef(false);
  const deployStartedAtRef = useRef(0);

  const clearProbeTimer = useCallback(() => {
    if (probeTimerRef.current !== null) {
      window.clearInterval(probeTimerRef.current);
      probeTimerRef.current = null;
    }
    probeInFlightRef.current = false;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearProbeTimer();
    };
  }, [clearProbeTimer]);

  const session = useAsync(() => api.saasSession(), []);
  const guide = useAsync(() => api.cloudflareGuide(activeLang), [activeLang]);

  const [step, setStep] = useState<WizardStep>(1);
  const [cfErrorDismissed, setCfErrorDismissed] = useState(false);

  // Step 1 state
  const [tokenScope, setTokenScope] = useState<TokenScope>("user");
  const [tokenPreset, setTokenPreset] = useState<TokenPreset>("full");
  const [showGuidePerms, setShowGuidePerms] = useState(false);
  const [apiToken, setApiToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [storageMode, setStorageMode] = useState<ByocStorageMode>("MANAGED");
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [verifiedSummary, setVerifiedSummary] = useState<ByocConnectionSummary | null>(null);
  const [verifying, setVerifying] = useState(false);

  // Step 2 state
  const [selectedZoneId, setSelectedZoneId] = useState("");
  const [primaryLocal, setPrimaryLocal] = useState("hello");
  const [customSubPreset, setCustomSubPreset] = useState<"mail" | "webmail" | "custom">("mail");
  const [customSubInput, setCustomSubInput] = useState("mail");
  const [showAddDomain, setShowAddDomain] = useState(false);
  const [newDomainName, setNewDomainName] = useState("");
  const [creatingZone, setCreatingZone] = useState(false);
  const [createdZone, setCreatedZone] = useState<ByocCreateZoneResult | null>(null);
  const [addedZones, setAddedZones] = useState<ByocDiscoveredZoneSummary[]>([]);
  const [zoneActionMsg, setZoneActionMsg] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [zoneActionErrObj, setZoneActionErrObj] = useState<unknown>(null);
  const [checkingZoneId, setCheckingZoneId] = useState<string | null>(null);
  const [refreshingZones, setRefreshingZones] = useState(false);

  const [preflight, setPreflight] = useState<ByocPreflightResult | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [preflightError, setPreflightError] = useState<unknown>(null);
  const [preflightNonce, setPreflightNonce] = useState(0);
  const [allowTakeover, setAllowTakeover] = useState(false);
  const [allowCustomDomainTakeover, setAllowCustomDomainTakeover] = useState(false);

  const [routingEmail, setRoutingEmail] = useState("");
  const [addingRouting, setAddingRouting] = useState(false);
  const [routingMsg, setRoutingMsg] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);

  // Step 3 state
  const [deploying, setDeploying] = useState(false);
  const [deploymentId, setDeploymentId] = useState<string | null>(null);
  const [deploymentSteps, setDeploymentSteps] = useState<ByocProvisionStep[]>([]);
  const [currentStepId, setCurrentStepId] = useState<string | null>(null);
  const [retryingStepId, setRetryingStepId] = useState<string | null>(null);
  const [resumableBanner, setResumableBanner] = useState<{
    id: string;
    cfAccountId: string;
    domain: string | null;
    status: string;
    steps: ByocProvisionStep[];
    resources: Record<string, unknown>;
  } | null>(null);
  const [inlineTokenStepId, setInlineTokenStepId] = useState<string | null>(null);
  const [inlineTokenInput, setInlineTokenInput] = useState("");

  // Step 4 state
  const [result, setResult] = useState<ByocExpressSetupResult | null>(null);
  const [oneTimeAccessKey, setOneTimeAccessKey] = useState<string | null>(null);
  const [showAccessKey, setShowAccessKey] = useState(false);
  const [openingInbox, setOpeningInbox] = useState(false);
  const [step4Deliverability, setStep4Deliverability] = useState<ByocDeliverabilityResult | null>(null);
  const [step4TlsLoading, setStep4TlsLoading] = useState(false);
  const [probe, setProbe] = useState<ByocProbeResult | null>(null);
  const [probeAutoCleanup, setProbeAutoCleanup] = useState(true);
  const [probeSending, setProbeSending] = useState(false);
  const [probePolling, setProbePolling] = useState(false);
  const [probeTimedOut, setProbeTimedOut] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);

  const [error, setError] = useState<unknown>(null);

  const rawCfError = useMemo(() => {
    const fromHash = query.get("cfError");
    if (fromHash) return fromHash;
    if (typeof window === "undefined") return null;
    return new URLSearchParams(window.location.search).get("cfError");
  }, [path, query]);

  const cfOAuthError = cfErrorDismissed ? null : resolveCfOAuthError(rawCfError, activeLang);

  const activeSummary = verifiedSummary ?? session.data?.byoc ?? null;
  const accounts = useMemo(() => activeSummary?.accounts ?? [], [activeSummary]);

  const zones = useMemo(() => {
    const base = activeSummary?.zones ?? [];
    if (addedZones.length === 0) return base;
    const seen = new Set(base.map((z) => z.id));
    return [...base, ...addedZones.filter((z) => !seen.has(z.id))];
  }, [activeSummary, addedZones]);

  const missingRequiredNames = useMemo(() => collectMissingRequired(activeSummary), [activeSummary]);
  const isSummaryBroken = Boolean(
    activeSummary && (activeSummary.saved === false || missingRequiredNames.length > 0),
  );
  const oauthEnabled = Boolean(session.data?.cloudflareOAuthEnabled || guide.data?.oauthAvailable);

  const storedManagedActive = Boolean(
    activeSummary?.connected &&
      activeSummary.hasStoredToken &&
      activeSummary.storageMode === "MANAGED" &&
      activeSummary.saved !== false,
  );
  const switchingManagedToEphemeral = storedManagedActive && storageMode === "EPHEMERAL";
  const hasSavedManagedToken = storedManagedActive && storageMode === "MANAGED";
  const trimmedToken = apiToken.trim();
  const ephemeralOnlyToken =
    !hasSavedManagedToken && trimmedToken.length >= 20 ? trimmedToken : undefined;
  const effectiveAccountId = selectedAccountId || activeSummary?.cfAccountId || "";

  const wantsStep2DeepLink = useMemo(() => {
    const hashStep = query.get("step");
    const hashAdd = query.get("addDomain");
    if (hashStep === "2" || hashAdd === "1" || hashAdd === "true") return true;
    if (typeof window === "undefined") return false;
    const sp = new URLSearchParams(window.location.search);
    return sp.get("step") === "2" || sp.get("addDomain") === "1" || sp.get("addDomain") === "true";
  }, [path, query]);

  // Sync initial storage mode & account from loaded session unless user explicitly edited it.
  useEffect(() => {
    const byoc = session.data?.byoc;
    if (!byoc) return;
    if (!storageModeTouchedRef.current && byoc.storageMode) {
      setStorageMode(byoc.storageMode);
    }
    if (!selectedAccountId && byoc.cfAccountId) {
      setSelectedAccountId(byoc.cfAccountId);
    }
  }, [session.data, selectedAccountId]);

  // Deep-link `/onboarding?step=2&addDomain=1`: jump straight to Step 2 when Cloudflare is connected.
  useEffect(() => {
    if (deepLinkAppliedRef.current || !wantsStep2DeepLink) return;
    if (!activeSummary?.connected || !activeSummary.hasStoredToken || isSummaryBroken) return;
    deepLinkAppliedRef.current = true;
    setStep(2);
    if (zones.length === 0) {
      setShowAddDomain(true);
    }
  }, [wantsStep2DeepLink, activeSummary, isSummaryBroken, zones.length]);

  // Hydrate unfinished RUNNING / PARTIAL deployment after F5/reload.
  useEffect(() => {
    if (resumeCheckedRef.current) return;
    if (!session.data?.authenticated || !session.data.byoc?.connected) return;
    resumeCheckedRef.current = true;
    let cancelled = false;
    api
      .cloudflareDeployments()
      .then((res) => {
        if (cancelled || !mountedRef.current) return;
        const latest = res.items?.[0];
        if (!latest) return;
        if (latest.status !== "RUNNING" && latest.status !== "PARTIAL") return;
        const startedMs = Date.parse(latest.startedAt);
        if (Number.isFinite(startedMs) && Date.now() - startedMs > 24 * 60 * 60 * 1000) return;
        const entry = {
          id: latest.id,
          cfAccountId: latest.cfAccountId,
          domain: latest.targetDomain ?? null,
          status: latest.status,
          steps: latest.steps ?? [],
          resources: latest.resources ?? {},
        };
        setResumableBanner(entry);
        // Auto-hydrate Step 3 for an actively running deployment unless user explicitly came to add another domain.
        if (latest.status === "RUNNING" && !wantsStep2DeepLink) {
          setDeploymentId(entry.id);
          setDeploymentSteps(entry.steps);
          const foundKey = extractAccessKey(null, entry.resources);
          if (foundKey) setOneTimeAccessKey(foundKey);
          setStep(3);
        }
      })
      .catch(() => {
        /* ignore optional hydration errors */
      });
    return () => {
      cancelled = true;
    };
  }, [session.data, wantsStep2DeepLink]);

  // Auto-select the first active zone when zones appear.
  useEffect(() => {
    if (zones.length === 0) {
      if (selectedZoneId) setSelectedZoneId("");
      return;
    }
    if (!selectedZoneId || !zones.some((z) => z.id === selectedZoneId)) {
      const preferred = zones.find((z) => z.status === "active" && z.type === "full")
        ?? zones.find((z) => z.status === "active")
        ?? zones[0];
      if (preferred) setSelectedZoneId(preferred.id);
    }
  }, [zones, selectedZoneId]);

  // Reset probe polling whenever leaving Step 4.
  useEffect(() => {
    if (step !== 4) {
      clearProbeTimer();
      setProbePolling(false);
    }
  }, [step, clearProbeTimer]);

  const selectedZone = useMemo(
    () => zones.find((z) => z.id === selectedZoneId) ?? null,
    [zones, selectedZoneId],
  );

  const cleanSubdomain = useMemo(() => {
    if (customSubPreset === "mail") return "mail";
    if (customSubPreset === "webmail") return "webmail";
    return sanitizeSubdomain(customSubInput);
  }, [customSubPreset, customSubInput]);

  const customHostname = selectedZone ? `${cleanSubdomain}.${selectedZone.name}` : undefined;

  // Fetch live TLS & deliverability status when entering Step 4.
  const resultZoneId = useMemo(() => {
    const fromResources = typeof result?.resources?.zoneId === "string" ? result.resources.zoneId : null;
    if (fromResources) return fromResources;
    if (selectedZone?.id) return selectedZone.id;
    const matched = activeSummary?.domains?.find((d) => d.name === result?.domain);
    return matched?.cfZoneId ?? null;
  }, [result, selectedZone, activeSummary]);

  const refreshStep4Tls = useCallback(
    async (zId: string) => {
      setStep4TlsLoading(true);
      try {
        const res = await api.cloudflareDomainDeliverability(zId);
        if (mountedRef.current) setStep4Deliverability(res);
      } catch {
        /* keep fallback TLS status from summary/resources */
      } finally {
        if (mountedRef.current) setStep4TlsLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (step !== 4 || !resultZoneId || (result?.storageMode ?? storageMode) === "EPHEMERAL") return;
    void refreshStep4Tls(resultZoneId);
  }, [step, resultZoneId, result?.storageMode, storageMode, refreshStep4Tls]);

  // Automatically run DNS & Sending preflight whenever a zone or custom hostname changes in Step 2.
  useEffect(() => {
    if (step !== 2 || !selectedZoneId) {
      setPreflight(null);
      setPreflightError(null);
      setPreflightLoading(false);
      return;
    }
    if (!hasSavedManagedToken && !ephemeralOnlyToken) {
      setPreflight(null);
      setPreflightError(
        tr(
          "Return to Step 1 and paste your Cloudflare API token to inspect DNS records.",
          "Quay lại Bước 1 và dán Cloudflare API token để kiểm tra bản ghi DNS.",
        ),
      );
      setPreflightLoading(false);
      return;
    }

    let cancelled = false;
    setPreflightLoading(true);
    setPreflightError(null);
    setAllowTakeover(false);
    setAllowCustomDomainTakeover(false);
    setRoutingMsg(null);

    api
      .cloudflarePreflight({
        zoneId: selectedZoneId,
        ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
        ...(ephemeralOnlyToken ? { apiToken: ephemeralOnlyToken } : {}),
        workerName: "mail-vault",
        ...(customHostname ? { customHostname } : {}),
      })
      .then((res) => {
        if (cancelled) return;
        setPreflight(res);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setPreflight(null);
        setPreflightError(err);
      })
      .finally(() => {
        if (!cancelled) setPreflightLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [step, selectedZoneId, customHostname, effectiveAccountId, hasSavedManagedToken, ephemeralOnlyToken, preflightNonce, tr]);

  const cleanLocal =
    primaryLocal.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "") || "hello";
  const previewAddress = selectedZone ? `${cleanLocal}@${selectedZone.name}` : `${cleanLocal}@yourdomain.com`;
  const previewNodeUrl = customHostname ? `https://${customHostname}` : `https://${cleanSubdomain}.yourdomain.com`;

  const templateUrl = useMemo(() => {
    const candidate = guide.data?.templates?.[tokenScope]?.[tokenPreset];
    if (isSafeHttpUrl(candidate)) return candidate;
    if (isSafeHttpUrl(guide.data?.dashboardUrl)) return guide.data.dashboardUrl;
    return DEFAULT_CF_TOKENS_URL;
  }, [guide.data, tokenScope, tokenPreset]);

  const fullTemplateUrl = useMemo(() => {
    const candidate = guide.data?.templates?.[tokenScope]?.full ?? guide.data?.templates?.user?.full;
    if (isSafeHttpUrl(candidate)) return candidate;
    if (isSafeHttpUrl(guide.data?.dashboardUrl)) return guide.data.dashboardUrl;
    return DEFAULT_CF_TOKENS_URL;
  }, [guide.data, tokenScope]);

  const connectWithToken = useCallback(
    async (opts: { token: string; accountId?: string; mode: ByocStorageMode; autoAdvance: boolean }) => {
      setVerifying(true);
      setError(null);
      setCfErrorDismissed(true);
      try {
        const summary = await api.cloudflareConnect({
          apiToken: opts.token,
          ...(opts.accountId ? { accountId: opts.accountId } : {}),
          storageMode: opts.mode,
        });
        if (!mountedRef.current) return;
        setVerifiedSummary(summary);
        setAddedZones([]);
        setCreatedZone(null);
        if (summary.cfAccountId) setSelectedAccountId(summary.cfAccountId);
        if (summary.storageMode) {
          setStorageMode(summary.storageMode);
        }
        session.reload();

        const firstActive =
          summary.zones.find((z) => z.status === "active" && z.type === "full") ??
          summary.zones.find((z) => z.status === "active") ??
          summary.zones[0];
        setSelectedZoneId(firstActive?.id ?? "");

        const missing = collectMissingRequired(summary);
        const rejected = summary.saved === false || missing.length > 0;
        if (rejected) {
          return;
        }

        if (opts.autoAdvance) {
          if (summary.zones.length === 0) {
            setShowAddDomain(true);
          }
          setStep(2);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err);
      } finally {
        if (mountedRef.current) setVerifying(false);
      }
    },
    [session],
  );

  async function handleVerifyToken(e: React.FormEvent) {
    e.preventDefault();
    if (trimmedToken.length < 20) return;
    await connectWithToken({
      token: trimmedToken,
      accountId: selectedAccountId || undefined,
      mode: storageMode,
      autoAdvance: true,
    });
  }

  async function handleAccountChange(nextAccountId: string) {
    setSelectedAccountId(nextAccountId);
    setError(null);
    if (!nextAccountId) return;
    if (trimmedToken.length >= 20) {
      await connectWithToken({
        token: trimmedToken,
        accountId: nextAccountId,
        mode: storageMode,
        autoAdvance: false,
      });
      return;
    }
    if (activeSummary?.hasStoredToken) {
      setVerifying(true);
      try {
        const updated = await api.cloudflareSelectAccount(nextAccountId);
        if (!mountedRef.current) return;
        setVerifiedSummary(updated);
        setAddedZones([]);
        setCreatedZone(null);
        const firstActive =
          updated.zones.find((z) => z.status === "active" && z.type === "full") ??
          updated.zones.find((z) => z.status === "active") ??
          updated.zones[0];
        setSelectedZoneId(firstActive?.id ?? "");
        session.reload();
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err);
      } finally {
        if (mountedRef.current) setVerifying(false);
      }
    }
  }

  async function handleRefreshZones() {
    setRefreshingZones(true);
    setZoneActionMsg(null);
    setError(null);
    try {
      if (hasSavedManagedToken) {
        const fresh = await api.cloudflareStatus();
        if (!mountedRef.current) return;
        setVerifiedSummary(fresh);
        setAddedZones((prev) => prev.filter((z) => !fresh.zones.some((fz) => fz.id === z.id)));
        session.reload();
      } else if (ephemeralOnlyToken) {
        const fresh = await api.cloudflareConnect({
          apiToken: ephemeralOnlyToken,
          ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
          storageMode,
        });
        if (!mountedRef.current) return;
        setVerifiedSummary(fresh);
        setAddedZones((prev) => prev.filter((z) => !fresh.zones.some((fz) => fz.id === z.id)));
        session.reload();
      }
      setPreflightNonce((n) => n + 1);
      setZoneActionMsg({
        tone: "ok",
        text: tr("Domain list refreshed.", "Đã làm mới danh sách tên miền."),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      setZoneActionMsg({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("common.error"),
      });
    } finally {
      if (mountedRef.current) setRefreshingZones(false);
    }
  }

  async function handleCreateZone(e: React.FormEvent) {
    e.preventDefault();
    const cleanDomain = newDomainName.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (!cleanDomain || !cleanDomain.includes(".")) return;
    setCreatingZone(true);
    setZoneActionMsg(null);
    setZoneActionErrObj(null);
    setError(null);
    try {
      const created = await api.cloudflareCreateZone({
        name: cleanDomain,
        ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
        ...(ephemeralOnlyToken ? { apiToken: ephemeralOnlyToken } : {}),
      });
      if (!mountedRef.current) return;
      setCreatedZone(created);
      setNewDomainName("");
      const zoneEntry: ByocDiscoveredZoneSummary = {
        id: created.id,
        name: created.name,
        status: created.status,
        type: "full",
        ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
      };
      setAddedZones((prev) => (prev.some((z) => z.id === created.id) ? prev : [...prev, zoneEntry]));
      setSelectedZoneId(created.id);
      setZoneActionMsg({
        tone: "ok",
        text: tr(
          `Added ${created.name}. Point your domain registrar to the nameservers below, then check activation.`,
          `Đã thêm ${created.name}. Hãy trỏ nameserver tại nhà đăng ký tên miền về các địa chỉ bên dưới rồi kiểm tra kích hoạt.`,
        ),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      setZoneActionErrObj(err);
    } finally {
      if (mountedRef.current) setCreatingZone(false);
    }
  }

  async function handleCheckZoneActivation(zoneIdToCheck: string) {
    setCheckingZoneId(zoneIdToCheck);
    setZoneActionMsg(null);
    try {
      const res = await api.cloudflareCheckZoneActivation(
        zoneIdToCheck,
        ephemeralOnlyToken ? { apiToken: ephemeralOnlyToken } : {},
      );
      if (!mountedRef.current) return;
      setCreatedZone((prev) => (prev && prev.id === res.id ? { ...prev, status: res.status } : prev));
      setAddedZones((prev) => prev.map((z) => (z.id === res.id ? { ...z, status: res.status } : z)));
      setVerifiedSummary((prev) =>
        prev
          ? { ...prev, zones: prev.zones.map((z) => (z.id === res.id ? { ...z, status: res.status } : z)) }
          : prev,
      );
      const isActive = res.status === "active";
      setZoneActionMsg({
        tone: isActive ? "ok" : "warn",
        text:
          res.message ||
          (isActive
            ? tr("Zone is now active on Cloudflare.", "Tên miền đã hoạt động trên Cloudflare.")
            : tr(
                `Zone status is "${res.status}". Cloudflare has queued an activation check.`,
                `Trạng thái tên miền là "${res.status}". Cloudflare đã xếp hàng kiểm tra kích hoạt.`,
              )),
      });
      if (isActive) {
        setPreflightNonce((n) => n + 1);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setZoneActionMsg({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("common.error"),
      });
    } finally {
      if (mountedRef.current) setCheckingZoneId(null);
    }
  }

  async function handleAddRoutingAddress(e: React.FormEvent) {
    e.preventDefault();
    const cleanEmail = routingEmail.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes("@")) return;
    setAddingRouting(true);
    setRoutingMsg(null);
    try {
      const res = await api.cloudflareAddRoutingAddress({
        email: cleanEmail,
        ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
        ...(ephemeralOnlyToken ? { apiToken: ephemeralOnlyToken } : {}),
      });
      if (!mountedRef.current) return;
      setRoutingEmail("");
      setRoutingMsg({
        tone: "ok",
        text: res.verified
          ? tr(`${res.email} is already verified.`, `${res.email} đã được xác minh.`)
          : tr(
              `Verification email sent to ${res.email}. Open it to confirm before sending to that address.`,
              `Đã gửi email xác minh tới ${res.email}. Hãy mở email để xác nhận trước khi gửi tới địa chỉ này.`,
            ),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      setRoutingMsg({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("common.error"),
      });
    } finally {
      if (mountedRef.current) setAddingRouting(false);
    }
  }

  const runDeploymentLoop = useCallback(
    async (
      depId: string,
      tokenForRun: string | undefined,
      initialRetryIds: string[] = [],
      overrides?: { allowTakeover?: boolean; allowCustomDomainTakeover?: boolean },
    ) => {
      const retryQueue = [...initialRetryIds];
      const useTakeover = overrides?.allowTakeover ?? allowTakeover;
      const useCustomTakeover = overrides?.allowCustomDomainTakeover ?? allowCustomDomainTakeover;
      for (let i = 0; i < MAX_DEPLOY_LOOP; i += 1) {
        if (!mountedRef.current) return;
        const retryStepId = retryQueue.shift();
        setRetryingStepId(retryStepId ?? null);

        const stepRes = await api.cloudflareRunDeploymentStep(depId, {
          ...(tokenForRun ? { apiToken: tokenForRun } : {}),
          allowTakeover: useTakeover,
          allowCustomDomainTakeover: useCustomTakeover,
          ...(retryStepId ? { retryStepId } : {}),
        });
        if (!mountedRef.current) return;

        setDeploymentSteps(stepRes.steps ?? []);
        setCurrentStepId(stepRes.currentStep ?? null);

        const discoveredKey = extractAccessKey(stepRes.result?.oneTimeAccessKey, stepRes.resources);
        if (discoveredKey) {
          setOneTimeAccessKey(discoveredKey);
        }

        if (stepRes.done) {
          // If caller asked to retry multiple failed/blocked steps, enqueue any remaining still-bad ones.
          const nextRemainingIdx = retryQueue.findIndex((rid) => {
            const found = stepRes.steps?.find((s) => s.id === rid);
            return found ? isStepBad(found.status) : false;
          });
          if (nextRemainingIdx >= 0) {
            retryQueue.splice(0, nextRemainingIdx);
            continue;
          }

          const finalResult: ByocExpressSetupResult = stepRes.result ?? {
            deploymentId: stepRes.id,
            accountId: stepRes.cfAccountId,
            status: stepRes.status,
            durationMs: Math.max(0, Date.now() - deployStartedAtRef.current),
            domain: selectedZone?.name ?? (typeof stepRes.resources?.domain === "string" ? stepRes.resources.domain : null),
            primaryAlias:
              typeof stepRes.resources?.primaryAlias === "string"
                ? stepRes.resources.primaryAlias
                : selectedZone
                  ? `${cleanLocal}@${selectedZone.name}`
                  : null,
            mailboxUrl: typeof stepRes.resources?.mailboxUrl === "string" ? stepRes.resources.mailboxUrl : null,
            workersDevUrl:
              typeof stepRes.resources?.workersDevUrl === "string" ? stepRes.resources.workersDevUrl : null,
            d1DatabaseId:
              typeof stepRes.resources?.d1DatabaseId === "string" ? stepRes.resources.d1DatabaseId : null,
            storageMode,
            steps: stepRes.steps ?? [],
            resources: stepRes.resources ?? {},
          };

          const finalKey = extractAccessKey(finalResult.oneTimeAccessKey, finalResult.resources);
          if (finalKey) {
            setOneTimeAccessKey(finalKey);
          }

          setResumableBanner(null);
          setResult(finalResult);
          if (finalResult.storageMode === "MANAGED") {
            setApiToken("");
          }
          session.reload();
          void onComplete?.();
          if (finalResult.status !== "FAILED") {
            setStep(4);
          } else if (stepRes.errorMessage) {
            setError(stepRes.errorMessage);
          }
          return;
        }
      }

      if (mountedRef.current) {
        setError(
          tr(
            "Deployment did not complete within the expected number of steps. Retry any pending or failed step below.",
            "Quá trình triển khai chưa hoàn tất trong số bước dự kiến. Hãy thử lại bước đang chờ hoặc lỗi bên dưới.",
          ),
        );
      }
    },
    [allowTakeover, allowCustomDomainTakeover, selectedZone, cleanLocal, storageMode, session, onComplete, tr],
  );

  async function handleDeploy() {
    if (!selectedZone || deploying) return;
    clearProbeTimer();
    setError(null);
    setResult(null);
    setResumableBanner(null);
    setDeploymentId(null);
    setDeploymentSteps([]);
    setCurrentStepId(null);
    setRetryingStepId(null);
    setInlineTokenStepId(null);
    setInlineTokenInput("");
    setOneTimeAccessKey(null);
    setShowAccessKey(false);
    setStep4Deliverability(null);
    setProbe(null);
    setProbeError(null);
    setProbePolling(false);
    setProbeTimedOut(false);
    setStep(3);
    setDeploying(true);
    deployStartedAtRef.current = Date.now();

    const tokenForRun = ephemeralOnlyToken;
    if (hasSavedManagedToken && apiToken) {
      setApiToken("");
    }

    try {
      const init = await api.cloudflareExpressSetup({
        ...(tokenForRun ? { apiToken: tokenForRun } : {}),
        ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
        zoneId: selectedZone.id,
        primaryLocal: cleanLocal,
        storageMode,
        workerName: "mail-vault",
        attachCustomDomain: true,
        ...(customHostname ? { customHostname } : {}),
        allowTakeover,
        allowCustomDomainTakeover,
        sendTestEmail: true,
        resumable: true,
        lang: activeLang === "vi" ? "vi" : "en",
      });
      if (!mountedRef.current) return;

      setDeploymentId(init.deploymentId);
      setDeploymentSteps(init.steps ?? []);
      const initKey = extractAccessKey(init.oneTimeAccessKey, init.resources);
      if (initKey) setOneTimeAccessKey(initKey);

      if (init.status !== "RUNNING") {
        setResult(init);
        if (init.storageMode === "MANAGED") setApiToken("");
        session.reload();
        void onComplete?.();
        if (init.status !== "FAILED") {
          setStep(4);
        }
        return;
      }

      await runDeploymentLoop(init.deploymentId, tokenForRun);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err);
    } finally {
      if (mountedRef.current) {
        setDeploying(false);
        setRetryingStepId(null);
      }
    }
  }

  async function handleRetrySteps(
    stepIds: string[],
    opts?: { allowTakeover?: boolean; allowCustomDomainTakeover?: boolean; tokenOverride?: string },
  ) {
    if (!deploymentId || deploying || stepIds.length === 0) return;
    const tokenForRetry = opts?.tokenOverride ?? ephemeralOnlyToken;
    if (!hasSavedManagedToken && !tokenForRetry) {
      setError(
        tr(
          "Your Zero-Retention token is not stored. Return to Step 1 and paste it again to retry.",
          "Token Không lưu trữ không được lưu lại. Hãy quay lại Bước 1 và dán lại để thử lại.",
        ),
      );
      return;
    }
    if (opts?.allowTakeover) setAllowTakeover(true);
    if (opts?.allowCustomDomainTakeover) setAllowCustomDomainTakeover(true);
    setError(null);
    setStep(3);
    setDeploying(true);
    try {
      await runDeploymentLoop(deploymentId, tokenForRetry, stepIds, {
        ...(opts?.allowTakeover ? { allowTakeover: true } : {}),
        ...(opts?.allowCustomDomainTakeover ? { allowCustomDomainTakeover: true } : {}),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err);
    } finally {
      if (mountedRef.current) {
        setDeploying(false);
        setRetryingStepId(null);
      }
    }
  }

  async function handleResumeActiveDeployment() {
    if (!resumableBanner || deploying) return;
    setError(null);
    setDeploymentId(resumableBanner.id);
    setDeploymentSteps(resumableBanner.steps);
    const foundKey = extractAccessKey(null, resumableBanner.resources);
    if (foundKey) setOneTimeAccessKey(foundKey);
    const badIds = resumableBanner.steps.filter((s) => isStepBad(s.status)).map((s) => s.id);
    setStep(3);
    setDeploying(true);
    deployStartedAtRef.current = Date.now();
    try {
      await runDeploymentLoop(resumableBanner.id, ephemeralOnlyToken, badIds);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err);
    } finally {
      if (mountedRef.current) {
        setDeploying(false);
        setRetryingStepId(null);
      }
    }
  }

  async function handleInlineTokenRetry(stepId: string) {
    const freshTok = inlineTokenInput.trim();
    if (freshTok.length < 20 || !deploymentId || deploying) return;
    setError(null);
    setDeploying(true);
    try {
      if (storageMode === "MANAGED") {
        const updated = await api.cloudflareConnect({
          apiToken: freshTok,
          ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
          storageMode: "MANAGED",
        });
        if (!mountedRef.current) return;
        setVerifiedSummary(updated);
        session.reload();
      } else {
        setApiToken(freshTok);
      }
      setInlineTokenStepId(null);
      setInlineTokenInput("");
      await runDeploymentLoop(deploymentId, storageMode === "EPHEMERAL" ? freshTok : undefined, [stepId]);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err);
    } finally {
      if (mountedRef.current) {
        setDeploying(false);
        setRetryingStepId(null);
      }
    }
  }

  async function handleOpenInbox() {
    if (openingInbox) return;
    setOpeningInbox(true);
    try {
      await Promise.resolve(session.reload());
      if (onComplete) {
        await onComplete();
      } else {
        await api.saasSession().catch(() => null);
      }
      if (mountedRef.current) {
        navigate("/inbox");
      }
    } finally {
      if (mountedRef.current) setOpeningInbox(false);
    }
  }

  function handleDownloadRecoveryKit(accessKey: string, res: ByocExpressSetupResult, mode: ByocStorageMode) {
    const lines = [
      "MailVault Sovereign BYOC Recovery Kit",
      `Generated: ${new Date().toISOString()}`,
      `Storage mode: ${mode}`,
      `Domain: ${res.domain ?? "-"}`,
      `Primary address: ${res.primaryAlias ?? "-"}`,
      `Custom mailbox URL: ${res.mailboxUrl ?? "-"}`,
      `Fallback workers.dev URL: ${res.workersDevUrl ?? "-"}`,
      "",
      `OWNER_ACCESS_KEY=${accessKey}`,
      "",
      "Store this file in a password manager and delete the local copy.",
    ];
    const blob = new Blob([lines.join("\n")], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    const safeDomain = (res.domain ?? "mailvault").replace(/[^a-z0-9.-]/gi, "-");
    link.download = `mailvault-recovery-${safeDomain}.txt`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function handleSendProbe() {
    const target = result?.primaryAlias;
    if (!target || probeSending) return;
    clearProbeTimer();
    setProbeSending(true);
    setProbeError(null);
    setProbeTimedOut(false);
    setProbe(null);
    const cleanupFlag = probeAutoCleanup;
    try {
      const started = await api.cloudflareSendProbe({ to: target, mode: "bidirectional" });
      if (!mountedRef.current) return;
      setProbe(started);
      if (started.arrived || !started.sent || !started.probeId) {
        if (!started.sent && !started.arrived) {
          setProbeError(
            started.detail ||
              tr(
                "Could not send the live verification email yet.",
                "Chưa thể gửi email xác minh trực tiếp lúc này.",
              ),
          );
        }
        return;
      }

      const deadline = Date.now() + PROBE_TIMEOUT_MS;
      const probeId = started.probeId;
      setProbePolling(true);
      probeTimerRef.current = window.setInterval(() => {
        if (!mountedRef.current) {
          clearProbeTimer();
          return;
        }
        if (probeInFlightRef.current) return;
        probeInFlightRef.current = true;
        api
          .cloudflareCheckProbe(probeId, { cleanup: cleanupFlag })
          .then((checked) => {
            if (!mountedRef.current) return;
            setProbe(checked);
            if (checked.arrived) {
              clearProbeTimer();
              setProbePolling(false);
            } else if (Date.now() >= deadline) {
              clearProbeTimer();
              setProbePolling(false);
              setProbeTimedOut(true);
            }
          })
          .catch((err: unknown) => {
            if (!mountedRef.current) return;
            clearProbeTimer();
            setProbePolling(false);
            setProbeError(err instanceof ApiClientError ? err.message : t("common.error"));
          })
          .finally(() => {
            probeInFlightRef.current = false;
          });
      }, PROBE_INTERVAL_MS);
    } catch (err) {
      if (!mountedRef.current) return;
      setProbeError(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      if (mountedRef.current) setProbeSending(false);
    }
  }

  const railSteps: Array<{ num: WizardStep; label: string }> = [
    { num: 1, label: t("onboard.step1") },
    { num: 2, label: t("onboard.step2") },
    { num: 3, label: t("onboard.step3") },
    { num: 4, label: t("onboard.step4") },
  ];

  const zoneIneligible = Boolean(
    selectedZone && (selectedZone.status !== "active" || selectedZone.type !== "full"),
  );
  const preflightIneligible = Boolean(preflight && !preflight.eligible);
  const needsTokenForStep2 = !hasSavedManagedToken && !ephemeralOnlyToken;
  const canDeploy = Boolean(
    selectedZone &&
      !zoneIneligible &&
      !preflightIneligible &&
      !needsTokenForStep2 &&
      !deploying,
  );

  const visibleSteps = deploymentSteps.length > 0 ? deploymentSteps : (result?.steps ?? []);
  const effectiveStorageMode: ByocStorageMode = result?.storageMode ?? storageMode;
  const effectiveAccessKey = oneTimeAccessKey || result?.oneTimeAccessKey || null;
  const failedOrBlockedSteps = useMemo(
    () => (result?.steps ?? []).filter((s) => isStepBad(s.status)),
    [result],
  );
  const isPartial = result?.status === "PARTIAL";
  const showStoredBanner = Boolean(
    activeSummary?.connected &&
      activeSummary.hasStoredToken &&
      activeSummary.saved !== false &&
      !trimmedToken,
  );
  const canContinueStored =
    showStoredBanner && missingRequiredNames.length === 0 && !switchingManagedToEphemeral;

  const liveTlsStatus =
    step4Deliverability?.tlsStatus ??
    (typeof result?.resources?.tlsStatus === "string" ? result.resources.tlsStatus : null) ??
    activeSummary?.domains?.find((d) => d.name === result?.domain)?.tlsStatus ??
    "UNCONFIGURED";
  const tlsBadge = tlsPillTone(liveTlsStatus);

  const topoNodes: Array<{ id: string; label: string; done: boolean; active: boolean }> = [
    {
      id: "domain",
      label: selectedZone?.name ?? result?.domain ?? t("onboard.topoDomain"),
      done: step > 2 || (step === 2 && Boolean(selectedZone)),
      active: step === 1 || step === 2,
    },
    {
      id: "routing",
      label: t("onboard.topoRouting"),
      done:
        (step === 4 && !isPartial) ||
        visibleSteps.some((s) => /routing|mx|catch/i.test(s.id) && isStepDone(s.status)),
      active: step === 3 || (step === 2 && Boolean(preflight?.routingEnabled)),
    },
    {
      id: "worker",
      label: t("onboard.topoWorker"),
      done:
        (step === 4 && !isPartial) ||
        visibleSteps.some((s) => /worker|deploy|domain/i.test(s.id) && isStepDone(s.status)),
      active: step === 3,
    },
    {
      id: "storage",
      label: t("onboard.topoStorage"),
      done:
        (step === 4 && !isPartial) ||
        Boolean(result?.d1DatabaseId) ||
        visibleSteps.some((s) => /d1|r2|schema/i.test(s.id) && isStepDone(s.status)),
      active: step === 3,
    },
  ];

  return (
    <div className="wizard-page">
      <div className="wizard-shell fade-in">
        <aside className="wizard-aside">
          {/* 4-Step Vertical Progress Rail */}
          <nav className="wizard-rail" aria-label={t("onboard.stepsLabel")}>
            {railSteps.map((rs) => {
              const isDone = step > rs.num || (step === 4 && rs.num === 4 && !isPartial);
              const isActive = (step === rs.num && step !== 4) || (step === 4 && rs.num === 4 && isPartial);
              return (
                <div
                  key={rs.num}
                  className={`wizard-rail-step${isActive ? " is-active" : ""}${isDone ? " is-done" : ""}`}
                >
                  <span className="wizard-rail-num">{isDone ? "✓" : rs.num}</span>
                  <span>{rs.label}</span>
                </div>
              );
            })}
          </nav>

          {/* Live Architecture Topology Panel */}
          <div className="wizard-topo" role="region" aria-label={t("onboard.topoLabel")}>
            {topoNodes.map((node, idx) => (
              <div key={node.id} className="wizard-topo-row">
                <span
                  className={`wizard-topo-node${node.done ? " is-done" : node.active ? " is-active" : ""}`}
                >
                  <span className="wizard-topo-dot" aria-hidden="true" />
                  <span>{node.label}</span>
                </span>
                {idx < topoNodes.length - 1 ? (
                  <span className="wizard-topo-arrow" aria-hidden="true">↓</span>
                ) : null}
              </div>
            ))}
          </div>
        </aside>

        <div className="wizard-main">
          {/* Resumable deployment banner after F5/reload */}
          {resumableBanner && !deploying && step !== 4 ? (
            <div
              className="banner warn"
              role="status"
              style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}
            >
              <div className="stack" style={{ gap: 2 }}>
                <b>
                  {t("onboard.resumeBannerTitle", {
                    domain: resumableBanner.domain ?? "Cloudflare BYOC",
                  })}
                </b>
                <span style={{ fontSize: 13 }}>
                  {t("onboard.resumeBannerDesc", { status: resumableBanner.status })}
                </span>
              </div>
              <div className="row wrap" style={{ gap: 8 }}>
                <button
                  type="button"
                  className="primary small"
                  onClick={() => void handleResumeActiveDeployment()}
                >
                  {t("onboard.resumeBtn")}
                </button>
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => setResumableBanner(null)}
                >
                  {t("onboard.dismissResumeBtn")}
                </button>
              </div>
            </div>
          ) : null}

          {/* STEP 1: Connect Cloudflare */}
          {step === 1 ? (
          <div className="wizard-card">
            <div className="wizard-head">
              <span className="mkt-tag-pill">
                <IconSparkles size={13} />
                <span>{t("onboard.heroTag")}</span>
              </span>
              <h1>{t("onboard.step1Heading")}</h1>
              <p>{t("onboard.step1Sub")}</p>
            </div>

            {cfOAuthError ? (
              <div className="banner error" role="alert">
                <span>{cfOAuthError}</span>
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => setCfErrorDismissed(true)}
                  aria-label={t("common.close")}
                >
                  ✕
                </button>
              </div>
            ) : null}

            {showStoredBanner && activeSummary ? (
              <div
                className={`banner ${missingRequiredNames.length > 0 || switchingManagedToEphemeral ? "warn" : "ok"}`}
                style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}
              >
                <div className="row" style={{ gap: 10 }}>
                  {missingRequiredNames.length > 0 || switchingManagedToEphemeral ? (
                    <IconShieldAlert size={18} />
                  ) : (
                    <IconCheckCircle size={18} />
                  )}
                  <div>
                    <b>
                      {t("onboard.connectedAs", {
                        name: activeSummary.cfAccountName ?? activeSummary.cfAccountId ?? "Cloudflare",
                      })}
                    </b>
                    <div style={{ fontSize: 12.5, opacity: 0.9 }}>
                      {tr(
                        `${activeSummary.zones.length} zone(s) (${activeSummary.tokenHint ?? "Managed AES-256"})`,
                        `${activeSummary.zones.length} tên miền (${activeSummary.tokenHint ?? "Managed AES-256"})`,
                      )}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  className="primary"
                  disabled={!canContinueStored}
                  onClick={() => {
                    if (zones.length === 0) setShowAddDomain(true);
                    setStep(2);
                  }}
                >
                  {t("onboard.continueToDomain")} →
                </button>
              </div>
            ) : null}

            {isSummaryBroken ? (
              <div className="banner error" role="alert" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
                <b>
                  {activeSummary?.saved === false
                    ? tr(
                        "Token was not saved because it is missing required Cloudflare permissions.",
                        "Token chưa được lưu vì thiếu quyền Cloudflare bắt buộc.",
                      )
                    : tr(
                        "This Cloudflare token is missing required permissions.",
                        "Cloudflare token này đang thiếu quyền bắt buộc.",
                      )}
                </b>
                {missingRequiredNames.length > 0 ? (
                  <span style={{ fontSize: 13 }}>
                    {t("onboard.missingReqPerm", { perms: missingRequiredNames.join(", ") })}
                  </span>
                ) : null}
              </div>
            ) : null}

            {oauthEnabled ? (
              <div className="card-subtle stack" style={{ gap: 10 }}>
                <div className="row spread wrap" style={{ gap: 12 }}>
                  <div className="stack" style={{ gap: 2 }}>
                    <b style={{ fontSize: 14 }}>
                      {tr("Fastest: authorize directly with Cloudflare", "Nhanh nhất: ủy quyền trực tiếp với Cloudflare")}
                    </b>
                    <span className="muted" style={{ fontSize: 12.5 }}>
                      {tr(
                        "Sign in once via OAuth without copying an API token manually.",
                        "Đăng nhập 1 lần qua OAuth mà không cần sao chép API token thủ công.",
                      )}
                    </span>
                  </div>
                  <a className="btn primary" href={api.cloudflareOAuthStartUrl("/onboarding")}>
                    <IconCloud size={17} />
                    <span>{tr("Connect with Cloudflare", "Kết nối với Cloudflare")}</span>
                  </a>
                </div>
              </div>
            ) : null}

            {/* Pre-filled API Token Template section (expanded by default) */}
            <div className="wizard-token-bar" style={{ flexDirection: "column", alignItems: "stretch", gap: 12 }}>
              <div className="row spread wrap" style={{ gap: 10 }}>
                <div className="row" style={{ gap: 10 }}>
                  <IconKey size={18} style={{ color: "var(--accent)", flexShrink: 0 }} />
                  <span style={{ fontSize: 13.5, fontWeight: 650 }}>{t("onboard.openTokenPage")}</span>
                </div>
                <button
                  type="button"
                  className="ghost small"
                  aria-expanded={showGuidePerms}
                  onClick={() => setShowGuidePerms((v) => !v)}
                >
                  {showGuidePerms ? "▾" : "▸"} {t("byoc.guideToggle")}
                </button>
              </div>

              <div className="row wrap" style={{ gap: 10, justifyContent: "space-between" }}>
                <div className="row wrap" style={{ gap: 8 }}>
                  <div
                    className="seg"
                    role="group"
                    aria-label={tr("Token scope", "Phạm vi token")}
                  >
                    <button
                      type="button"
                      className={tokenScope === "user" ? "active" : ""}
                      aria-pressed={tokenScope === "user"}
                      onClick={() => setTokenScope("user")}
                    >
                      {tr("User Token", "Token người dùng")}
                    </button>
                    <button
                      type="button"
                      className={tokenScope === "account" ? "active" : ""}
                      aria-pressed={tokenScope === "account"}
                      onClick={() => setTokenScope("account")}
                    >
                      {tr("Account Token", "Token tài khoản")}
                    </button>
                  </div>
                  <div
                    className="seg"
                    role="group"
                    aria-label={tr("Permission preset", "Gói quyền")}
                  >
                    <button
                      type="button"
                      className={tokenPreset === "free" ? "active" : ""}
                      aria-pressed={tokenPreset === "free"}
                      onClick={() => setTokenPreset("free")}
                    >
                      {tr("Free (Minimal)", "Miễn phí (Tối thiểu)")}
                    </button>
                    <button
                      type="button"
                      className={tokenPreset === "full" ? "active" : ""}
                      aria-pressed={tokenPreset === "full"}
                      onClick={() => setTokenPreset("full")}
                    >
                      {tr("Full (with R2 & Sending)", "Đầy đủ (R2 & Gửi mail)")}
                    </button>
                  </div>
                </div>

                {guide.loading && !guide.data ? (
                  <Loading />
                ) : (
                  <a
                    href={templateUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`btn small ${oauthEnabled ? "tonal" : "primary"}`}
                  >
                    {tr("Open pre-filled template", "Mở mẫu điền sẵn")} ↗
                  </a>
                )}
              </div>

              {guide.error && !guide.data ? (
                <div className="row spread wrap" style={{ gap: 8 }}>
                  <ErrorBanner message={guide.error} />
                  <button type="button" className="small ghost" onClick={() => guide.reload()}>
                    {t("common.retry")}
                  </button>
                </div>
              ) : null}

              {guide.data && showGuidePerms ? (
                <div className="card-subtle stack" style={{ gap: 10, fontSize: 13 }}>
                  <div>
                    <b style={{ display: "block", marginBottom: 4 }}>{t("byoc.accountPerms")}:</b>
                    <ul style={{ margin: 0, paddingLeft: 18, color: "var(--muted)", lineHeight: 1.65 }}>
                      {guide.data.accountPermissions.map((p) => (
                        <li key={p}>{p}</li>
                      ))}
                    </ul>
                  </div>
                  <div>
                    <b style={{ display: "block", marginBottom: 4 }}>{t("byoc.zonePerms")}:</b>
                    <ul style={{ margin: 0, paddingLeft: 18, color: "var(--muted)", lineHeight: 1.65 }}>
                      {guide.data.zonePermissions.map((p) => (
                        <li key={p}>{p}</li>
                      ))}
                    </ul>
                  </div>
                  {guide.data.notes?.length ? (
                    <ul style={{ margin: 0, paddingLeft: 18, color: "var(--faint)", lineHeight: 1.55, fontSize: 12.5 }}>
                      {guide.data.notes.map((n) => (
                        <li key={n}>{n}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </div>

            <form onSubmit={(e) => void handleVerifyToken(e)} className="stack" style={{ gap: 20 }}>
              <div className="field">
                <label htmlFor="wizard-cf-token" style={{ fontWeight: 650, fontSize: 14 }}>
                  {t("byoc.tokenLabel")}
                </label>
                <div className="pw-wrap">
                  <input
                    id="wizard-cf-token"
                    className="wizard-input-lg"
                    style={{ paddingRight: 48 }}
                    type={showToken ? "text" : "password"}
                    autoComplete="off"
                    placeholder={t("onboard.tokenPlaceholder")}
                    value={apiToken}
                    onChange={(e) => setApiToken(e.target.value)}
                  />
                  <button
                    type="button"
                    className="pw-toggle"
                    aria-label={showToken ? t("auth.hidePassword") : t("auth.showPassword")}
                    aria-pressed={showToken}
                    onClick={() => setShowToken((v) => !v)}
                  >
                    {showToken ? <IconEyeOff size={18} /> : <IconEye size={18} />}
                  </button>
                </div>
                <span className="field-hint">{t("onboard.tokenAutoDetectHint")}</span>
              </div>

              {/* 2 Selectable Security Mode Cards */}
              <div className="stack" style={{ gap: 8 }}>
                <span style={{ fontWeight: 650, fontSize: 14 }}>{t("onboard.tokenSecurity")}</span>
                <div className="choice-grid">
                  <button
                    type="button"
                    className={`choice-card${storageMode === "MANAGED" ? " is-selected" : ""}`}
                    aria-pressed={storageMode === "MANAGED"}
                    onClick={() => {
                      storageModeTouchedRef.current = true;
                      setStorageMode("MANAGED");
                    }}
                  >
                    <div className="choice-card-top">
                      <span className="row" style={{ gap: 7 }}>
                        <IconShieldCheck size={16} style={{ color: "var(--accent)" }} />
                        <span>{t("onboard.modeManagedTitle")}</span>
                      </span>
                      {storageMode === "MANAGED" ? (
                        <IconCheckCircle size={17} style={{ color: "var(--accent)", flexShrink: 0 }} />
                      ) : null}
                    </div>
                    <p>{t("onboard.modeManagedDesc")}</p>
                  </button>

                  <button
                    type="button"
                    className={`choice-card${storageMode === "EPHEMERAL" ? " is-selected" : ""}`}
                    aria-pressed={storageMode === "EPHEMERAL"}
                    onClick={() => {
                      storageModeTouchedRef.current = true;
                      setStorageMode("EPHEMERAL");
                    }}
                  >
                    <div className="choice-card-top">
                      <span className="row" style={{ gap: 7 }}>
                        <IconLock size={16} style={{ color: "var(--muted)" }} />
                        <span>{t("onboard.modeEphemeralTitle")}</span>
                      </span>
                      {storageMode === "EPHEMERAL" ? (
                        <IconCheckCircle size={17} style={{ color: "var(--accent)", flexShrink: 0 }} />
                      ) : null}
                    </div>
                    <p>{t("onboard.modeEphemeralDesc")}</p>
                  </button>
                </div>
                {switchingManagedToEphemeral ? (
                  <div className="banner warn" role="status" style={{ fontSize: 13 }}>
                    {tr(
                      "You currently have a stored Managed token. Paste your API token once above and verify to switch to Zero-Retention mode.",
                      "Bạn hiện đang có token Managed được lưu. Hãy dán lại API token một lần ở trên và xác minh để chuyển sang chế độ Không lưu trữ.",
                    )}
                  </div>
                ) : null}
              </div>

              {accounts.length > 1 ? (
                <div className="field">
                  <label htmlFor="wizard-cf-account" style={{ fontWeight: 650, fontSize: 14 }}>
                    {tr("Cloudflare account", "Tài khoản Cloudflare")}
                  </label>
                  <select
                    id="wizard-cf-account"
                    value={effectiveAccountId}
                    disabled={verifying}
                    onChange={(e) => void handleAccountChange(e.target.value)}
                  >
                    {accounts.map((acct) => (
                      <option key={acct.id} value={acct.id}>
                        {acct.name} ({acct.id})
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}

              {/* Capability Check Diagnostics */}
              {activeSummary && activeSummary.capabilities.length > 0 ? (
                <div className="card-subtle stack" style={{ gap: 10 }}>
                  <b style={{ fontSize: 13.5 }}>{t("onboard.capSummary")}</b>
                  <div className="cap-grid">
                    {activeSummary.capabilities.map((cap) => {
                      const req = cap.required ?? REQUIRED_CAPS.has(cap.capability);
                      return (
                        <span
                          key={cap.capability}
                          className={`cap-chip ${cap.ok ? "is-ok" : req ? "is-missing" : ""}`}
                          title={cap.permission}
                        >
                          <span>{cap.ok ? "✓" : req ? "!" : "○"}</span>
                          <span>{cap.capability}</span>
                        </span>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {error ? <EntitlementErrorBanner error={error} /> : null}

              <div className="wizard-actions">
                <Link to="/console/byoc" className="btn ghost">
                  {t("onboard.skipToConsole")}
                </Link>
                <button
                  type="submit"
                  className="primary wizard-cta"
                  disabled={verifying || trimmedToken.length < 20}
                >
                  <IconCloud size={17} />
                  <span>{verifying ? t("onboard.verifying") : `${t("onboard.verifyBtn")} →`}</span>
                </button>
              </div>
            </form>
          </div>
        ) : null}

        {/* STEP 2: Pick or Add Domain & Preflight Diff */}
        {step === 2 ? (
          <div className="wizard-card">
            <div className="wizard-head">
              <span className="mkt-tag-pill">
                <IconGlobe size={13} />
                <span>{activeSummary?.cfAccountName ?? activeSummary?.cfAccountId ?? "Cloudflare"}</span>
              </span>
              <h1>{t("onboard.step2Heading")}</h1>
              <p>{t("onboard.step2Sub")}</p>
            </div>

            <div className="row spread wrap" style={{ gap: 8 }}>
              <b style={{ fontSize: 14 }}>{t("onboard.domainsLabel")}</b>
              <div className="row wrap" style={{ gap: 8 }}>
                <button
                  type="button"
                  className="ghost small"
                  disabled={refreshingZones}
                  onClick={() => void handleRefreshZones()}
                >
                  <IconRefresh size={14} />
                  <span>
                    {refreshingZones ? t("common.working") : tr("Refresh zones", "Làm mới tên miền")}
                  </span>
                </button>
                <button
                  type="button"
                  className="tonal small"
                  aria-expanded={showAddDomain || zones.length === 0}
                  onClick={() => setShowAddDomain((v) => !v)}
                >
                  {tr("+ Add new domain", "+ Thêm tên miền mới")}
                </button>
              </div>
            </div>

            {zones.length === 0 ? (
              <div className="banner warn">{t("onboard.noZones")}</div>
            ) : (
              <div className="zone-grid" role="radiogroup" aria-label={t("onboard.domainsLabel")}>
                {zones.map((z) => {
                  const selected = z.id === selectedZone?.id;
                  return (
                    <button
                      key={z.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`zone-card${selected ? " is-selected" : ""}`}
                      onClick={() => setSelectedZoneId(z.id)}
                    >
                      <div className="row spread" style={{ width: "100%" }}>
                        <b style={{ fontSize: 15 }}>{z.name}</b>
                        {selected ? (
                          <IconCheckCircle size={18} style={{ color: "var(--accent)", flexShrink: 0 }} />
                        ) : null}
                      </div>
                      <div className="row" style={{ gap: 6 }}>
                        <span className={`pill ${z.status === "active" ? "ready" : "conflict"}`}>
                          {z.status}
                        </span>
                        <span className="faint" style={{ fontSize: 12 }}>
                          {z.type}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {zones.length === 0 || showAddDomain ? (
              <div className="card-subtle stack" style={{ gap: 12 }}>
                <b style={{ fontSize: 14 }}>
                  {tr("Add a domain to Cloudflare", "Thêm tên miền vào Cloudflare")}
                </b>
                <form onSubmit={(e) => void handleCreateZone(e)} className="row wrap" style={{ gap: 8 }}>
                  <label htmlFor="wizard-new-domain" className="sr-only">
                    {tr("Domain name", "Tên miền")}
                  </label>
                  <input
                    id="wizard-new-domain"
                    type="text"
                    placeholder="example.com"
                    value={newDomainName}
                    onChange={(e) => setNewDomainName(e.target.value)}
                    style={{ flex: "1 1 220px" }}
                  />
                  <button
                    type="submit"
                    className="primary small"
                    disabled={creatingZone || !newDomainName.trim().includes(".")}
                  >
                    {creatingZone ? t("common.working") : tr("Add domain", "Thêm tên miền")}
                  </button>
                </form>

                {createdZone ? (
                  <div className="stack" style={{ gap: 8 }}>
                    <div className="row spread wrap" style={{ gap: 8 }}>
                      <span style={{ fontSize: 13 }}>
                        <b>{createdZone.name}</b>{" "}
                        <span className={`pill ${createdZone.status === "active" ? "ready" : "conflict"}`}>
                          {createdZone.status}
                        </span>
                      </span>
                      <div className="row wrap" style={{ gap: 6 }}>
                        <button
                          type="button"
                          className="small"
                          disabled={checkingZoneId === createdZone.id}
                          onClick={() => void handleCheckZoneActivation(createdZone.id)}
                        >
                          {checkingZoneId === createdZone.id
                            ? t("common.working")
                            : tr("Check activation", "Kiểm tra kích hoạt")}
                        </button>
                        <button
                          type="button"
                          className="small ghost"
                          disabled={refreshingZones}
                          onClick={() => void handleRefreshZones()}
                        >
                          {tr("Refresh zones", "Làm mới tên miền")}
                        </button>
                      </div>
                    </div>
                    {createdZone.nameServers.length > 0 ? (
                      <div className="stack" style={{ gap: 6 }}>
                        <span className="muted" style={{ fontSize: 12.5 }}>
                          {tr(
                            "Replace your registrar's nameservers with:",
                            "Thay thế nameserver tại nhà đăng ký bằng:",
                          )}
                        </span>
                        <ul className="record-list" style={{ margin: 0 }}>
                          {createdZone.nameServers.map((ns) => (
                            <li key={ns} className="row spread wrap" style={{ gap: 8 }}>
                              <code className="addr">{ns}</code>
                              <CopyButton text={ns} small />
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {zoneActionErrObj ? <EntitlementErrorBanner error={zoneActionErrObj} /> : null}
            {zoneActionMsg ? (
              <div
                className={`banner ${zoneActionMsg.tone}`}
                role={zoneActionMsg.tone === "error" ? "alert" : "status"}
                style={{ fontSize: 13 }}
              >
                {zoneActionMsg.text}
              </div>
            ) : null}

            {selectedZone && zoneIneligible ? (
              <div className="banner warn" role="alert" style={{ gap: 10 }}>
                <span style={{ fontSize: 13 }}>
                  {selectedZone.type !== "full"
                    ? tr(
                        `${selectedZone.name} uses "${selectedZone.type}" DNS setup. Cloudflare Email Routing requires a full DNS zone with active nameservers.`,
                        `${selectedZone.name} đang dùng chế độ DNS "${selectedZone.type}". Cloudflare Email Routing yêu cầu zone DNS đầy đủ với nameserver đã kích hoạt.`,
                      )
                    : tr(
                        `${selectedZone.name} is currently "${selectedZone.status}". Update your nameservers and wait until status is active before deploying Email Routing.`,
                        `${selectedZone.name} hiện đang ở trạng thái "${selectedZone.status}". Hãy cập nhật nameserver và đợi trạng thái active trước khi triển khai Email Routing.`,
                      )}
                </span>
                {selectedZone.status !== "active" ? (
                  <button
                    type="button"
                    className="small"
                    disabled={checkingZoneId === selectedZone.id}
                    onClick={() => void handleCheckZoneActivation(selectedZone.id)}
                  >
                    {checkingZoneId === selectedZone.id
                      ? t("common.working")
                      : tr("Check activation", "Kiểm tra kích hoạt")}
                  </button>
                ) : null}
              </div>
            ) : null}

            {/* Preflight DNS & Sending diff */}
            {selectedZone ? (
              <div className="card-subtle stack" style={{ gap: 12 }}>
                <div className="row spread wrap" style={{ gap: 8 }}>
                  <b style={{ fontSize: 14 }}>
                    {tr("DNS & Sending Preflight", "Kiểm tra trước DNS & Gửi mail")}
                  </b>
                  {preflight ? (
                    <span className={`pill ${preflight.eligible ? "ready" : "conflict"}`}>
                      {preflight.classification || (preflight.eligible ? t("status.ready") : t("status.conflict"))}
                    </span>
                  ) : null}
                </div>

                {preflightLoading ? (
                  <Loading label={tr("Inspecting existing DNS records...", "Đang kiểm tra bản ghi DNS hiện có...")} />
                ) : preflightError ? (
                  <div className="stack" style={{ gap: 8 }}>
                    <EntitlementErrorBanner error={preflightError} />
                    <div>
                      <button
                        type="button"
                        className="small ghost"
                        onClick={() => setPreflightNonce((n) => n + 1)}
                      >
                        {t("common.retry")}
                      </button>
                    </div>
                  </div>
                ) : preflight ? (
                  <div className="stack" style={{ gap: 10, fontSize: 13 }}>
                    {!preflight.eligible && preflight.eligibilityReason ? (
                      <div className="banner warn" role="alert">
                        {preflight.eligibilityReason}
                      </div>
                    ) : null}

                    <div className="row wrap" style={{ gap: 8 }}>
                      <span className={`pill ${preflight.spfRecords.length > 0 ? "ready" : "neutral"}`}>
                        SPF: {preflight.spfRecords.length > 0
                          ? tr("present", "đã có")
                          : tr("none yet", "chưa có")}
                      </span>
                      <span className={`pill ${preflight.hasDmarc ? "ready" : "neutral"}`}>
                        DMARC: {preflight.hasDmarc
                          ? tr("present", "đã có")
                          : tr("none yet", "chưa có")}
                      </span>
                      <span className={`pill ${preflight.routingEnabled ? "ready" : "neutral"}`}>
                        Email Routing: {preflight.routingEnabled
                          ? tr("enabled", "đã bật")
                          : tr("will enable", "sẽ bật")}
                      </span>
                    </div>

                    {preflight.sendingDmarcIssues.length > 0 ? (
                      <div className="banner warn" style={{ flexDirection: "column", alignItems: "stretch", gap: 4 }}>
                        <b>{tr("DMARC / Sending notes", "Lưu ý DMARC / Gửi mail")}</b>
                        <ul style={{ margin: 0, paddingLeft: 18 }}>
                          {preflight.sendingDmarcIssues.map((issue) => (
                            <li key={issue}>{issue}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}

                    {preflight.foreignMx.length > 0 || preflight.foreignCatchAll ? (
                      <div className="stack" style={{ gap: 8 }}>
                        <span style={{ fontWeight: 650 }}>
                          {tr("Existing mail records detected", "Phát hiện bản ghi mail hiện có")}
                        </span>
                        {preflight.foreignMx.length > 0 ? (
                          <ul className="record-list" style={{ margin: 0 }}>
                            {preflight.foreignMx.map((mx, idx) => (
                              <li key={mx.id ?? `${mx.name}-${mx.content}-${idx}`}>
                                <code className="addr">
                                  MX {mx.name} → {mx.content}
                                  {mx.priority != null ? ` (priority ${mx.priority})` : ""}
                                </code>
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        {preflight.foreignCatchAll && preflight.catchAllSummary ? (
                          <div className="muted" style={{ fontSize: 12.5 }}>
                            {tr("Existing catch-all:", "Catch-all hiện tại:")} {preflight.catchAllSummary}
                          </div>
                        ) : null}
                        <label
                          className="banner warn row"
                          style={{ gap: 10, alignItems: "flex-start", justifyContent: "flex-start", cursor: "pointer" }}
                        >
                          <input
                            type="checkbox"
                            checked={allowTakeover}
                            onChange={(e) => setAllowTakeover(e.target.checked)}
                            style={{ width: 18, height: 18, marginTop: 2, flexShrink: 0 }}
                          />
                          <span className="stack" style={{ gap: 2 }}>
                            <b>{t("onboard.takeoverLabel")}</b>
                            <span style={{ fontSize: 12.5, fontWeight: 400 }}>
                              {tr(
                                "Existing MX records will be backed up in your provisioning events before being replaced.",
                                "Các bản ghi MX hiện tại sẽ được sao lưu trong lịch sử cấp phát trước khi thay thế.",
                              )}
                            </span>
                          </span>
                        </label>
                      </div>
                    ) : (
                      <div className="muted" style={{ fontSize: 12.5 }}>
                        {tr(
                          "No conflicting foreign MX records found.",
                          "Không phát hiện bản ghi MX bên thứ ba xung đột.",
                        )}
                      </div>
                    )}

                    {preflight.customDomainConflicts.length > 0 ? (
                      <div className="stack" style={{ gap: 8 }}>
                        <span style={{ fontWeight: 650 }}>
                          {tr(
                            `DNS records already exist at ${preflight.customHostname}`,
                            `Đã có bản ghi DNS tại ${preflight.customHostname}`,
                          )}
                        </span>
                        <ul className="record-list" style={{ margin: 0 }}>
                          {preflight.customDomainConflicts.map((rec) => (
                            <li key={rec.id}>
                              <code className="addr">
                                {rec.type} {rec.name} → {rec.content}
                              </code>
                            </li>
                          ))}
                        </ul>
                        <label
                          className="banner warn row"
                          style={{ gap: 10, alignItems: "flex-start", justifyContent: "flex-start", cursor: "pointer" }}
                        >
                          <input
                            type="checkbox"
                            checked={allowCustomDomainTakeover}
                            onChange={(e) => setAllowCustomDomainTakeover(e.target.checked)}
                            style={{ width: 18, height: 18, marginTop: 2, flexShrink: 0 }}
                          />
                          <span className="stack" style={{ gap: 2 }}>
                            <b>
                              {tr(
                                `Replace existing DNS records for ${preflight.customHostname}`,
                                `Thay thế bản ghi DNS hiện có cho ${preflight.customHostname}`,
                              )}
                            </b>
                            <span style={{ fontSize: 12.5, fontWeight: 400 }}>
                              {tr(
                                "Leave unchecked to keep existing records and use the workers.dev fallback URL instead.",
                                "Bỏ chọn để giữ nguyên bản ghi hiện có và dùng URL dự phòng workers.dev.",
                              )}
                            </span>
                          </span>
                        </label>
                      </div>
                    ) : null}

                    {preflight.recipientMode === "verified_only" ? (
                      <div className="stack" style={{ gap: 8, paddingTop: 4 }}>
                        <div className="banner" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
                          <b style={{ fontSize: 13 }}>
                            {tr(
                              "Free-tier sending: verified recipients only",
                              "Gói miễn phí: chỉ gửi tới người nhận đã xác minh",
                            )}
                          </b>
                          <span className="muted" style={{ fontSize: 12.5 }}>
                            {tr(
                              "Your Cloudflare account currently allows Email Routing sends only to verified destination addresses. You can optionally add one now.",
                              "Tài khoản Cloudflare của bạn hiện chỉ cho phép gửi qua Email Routing tới các địa chỉ đích đã xác minh. Bạn có thể thêm ngay một địa chỉ bên dưới.",
                            )}
                          </span>
                          <form
                            onSubmit={(e) => void handleAddRoutingAddress(e)}
                            className="row wrap"
                            style={{ gap: 8, marginTop: 4 }}
                          >
                            <label htmlFor="wizard-routing-email" className="sr-only">
                              {tr("Verified destination email", "Email đích cần xác minh")}
                            </label>
                            <input
                              id="wizard-routing-email"
                              type="email"
                              placeholder="you@gmail.com"
                              value={routingEmail}
                              onChange={(e) => setRoutingEmail(e.target.value)}
                              style={{ flex: "1 1 200px" }}
                            />
                            <button
                              type="submit"
                              className="small"
                              disabled={addingRouting || !routingEmail.trim().includes("@")}
                            >
                              {addingRouting
                                ? t("common.working")
                                : tr("Add destination", "Thêm địa chỉ đích")}
                            </button>
                          </form>
                          {routingMsg ? (
                            <span
                              style={{
                                fontSize: 12.5,
                                color:
                                  routingMsg.tone === "error"
                                    ? "var(--danger)"
                                    : routingMsg.tone === "warn"
                                      ? "var(--warn)"
                                      : "var(--ok)",
                              }}
                            >
                              {routingMsg.text}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="field">
              <label htmlFor="wizard-local-part" style={{ fontWeight: 650, fontSize: 14 }}>
                {t("byoc.aliasLocalLabel")}
              </label>
              <div className="prefix-input-group">
                <input
                  id="wizard-local-part"
                  type="text"
                  placeholder="hello"
                  value={primaryLocal}
                  onChange={(e) => setPrimaryLocal(e.target.value)}
                />
                <span className="prefix-input-suffix">
                  @{selectedZone?.name ?? "domain.com"}
                </span>
              </div>
            </div>

            {/* Custom Hostname Selector */}
            <div className="field">
              <label htmlFor="wizard-custom-sub" style={{ fontWeight: 650, fontSize: 14 }}>
                {t("onboard.customHostLabel")}
              </label>
              <div className="row wrap" style={{ gap: 8, marginBottom: 6 }}>
                <div className="seg" role="group" aria-label={t("onboard.customHostLabel")}>
                  <button
                    type="button"
                    className={customSubPreset === "mail" ? "active" : ""}
                    aria-pressed={customSubPreset === "mail"}
                    onClick={() => {
                      setCustomSubPreset("mail");
                      setCustomSubInput("mail");
                    }}
                  >
                    mail.
                  </button>
                  <button
                    type="button"
                    className={customSubPreset === "webmail" ? "active" : ""}
                    aria-pressed={customSubPreset === "webmail"}
                    onClick={() => {
                      setCustomSubPreset("webmail");
                      setCustomSubInput("webmail");
                    }}
                  >
                    webmail.
                  </button>
                  <button
                    type="button"
                    className={customSubPreset === "custom" ? "active" : ""}
                    aria-pressed={customSubPreset === "custom"}
                    onClick={() => setCustomSubPreset("custom")}
                  >
                    {t("onboard.customHostCustom")}
                  </button>
                </div>
              </div>
              {customSubPreset === "custom" ? (
                <div className="prefix-input-group">
                  <input
                    id="wizard-custom-sub"
                    type="text"
                    placeholder="mail"
                    value={customSubInput}
                    onChange={(e) => setCustomSubInput(e.target.value)}
                  />
                  <span className="prefix-input-suffix">
                    .{selectedZone?.name ?? "domain.com"}
                  </span>
                </div>
              ) : null}
              <span className="field-hint">
                {t("onboard.customHostHint", { domain: selectedZone?.name ?? "yourdomain.com" })}
              </span>
            </div>

            {/* Live Preview Summary Card */}
            <div className="card-subtle stack" style={{ gap: 8 }}>
              <div className="row spread wrap" style={{ gap: 8 }}>
                <span className="muted" style={{ fontSize: 13 }}>{t("onboard.primaryAddressPreview")}</span>
                <code className="mono" style={{ fontWeight: 700, color: "var(--accent)" }}>
                  {previewAddress}
                </code>
              </div>
              <div className="row spread wrap" style={{ gap: 8 }}>
                <span className="muted" style={{ fontSize: 13 }}>{t("onboard.nodeUrlPreview")}</span>
                <code className="mono" style={{ fontSize: 13 }}>{previewNodeUrl}</code>
              </div>
            </div>

            {error ? <EntitlementErrorBanner error={error} /> : null}

            <div className="wizard-actions">
              <button type="button" className="ghost" onClick={() => setStep(1)}>
                ← {t("onboard.backBtn")}
              </button>
              <button
                type="button"
                className="primary wizard-cta"
                disabled={!canDeploy}
                onClick={() => void handleDeploy()}
              >
                <IconSparkles size={17} />
                <span>{t("onboard.deployBtn")} →</span>
              </button>
            </div>
          </div>
        ) : null}

        {/* STEP 3: Real Resumable Step-by-Step Deployment */}
        {step === 3 ? (
          <div className="wizard-card">
            <div className="wizard-head">
              <span className="mkt-tag-pill">
                <IconCloud size={13} />
                <span>{selectedZone?.name ?? "Cloudflare BYOC"}</span>
              </span>
              <h1>{t("onboard.step3Heading")}</h1>
              <p>{t("onboard.step3Sub")}</p>
            </div>

            {error ? <EntitlementErrorBanner error={error} /> : null}

            {deploying && visibleSteps.length === 0 ? (
              <Loading label={tr("Creating deployment...", "Đang khởi tạo tiến trình triển khai...")} />
            ) : (
              <ul className="pipeline-list" aria-live="polite">
                {visibleSteps.map((st, idx) => {
                  const done = isStepDone(st.status);
                  const bad = isStepBad(st.status);
                  const needsPermFix = bad && isMissingPermStep(st);
                  const needsTakeoverFix = bad && isTakeoverStep(st);
                  const running =
                    st.status === "running" ||
                    (deploying && (currentStepId === st.id || retryingStepId === st.id) && st.status === "pending");
                  return (
                    <li
                      key={st.id}
                      className={`pipeline-item${done ? " is-done" : running ? " is-running" : ""}`}
                      style={{ flexDirection: "column", alignItems: "stretch" }}
                    >
                      <div className="row spread wrap" style={{ gap: 12 }}>
                        <div className="row" style={{ gap: 10, minWidth: 0, alignItems: "flex-start", flex: 1 }}>
                          <span className="wizard-rail-num" style={{ width: 24, height: 24, marginTop: 1 }}>
                            {done ? "✓" : bad ? "!" : idx + 1}
                          </span>
                          <div className="stack" style={{ gap: 2, minWidth: 0 }}>
                            <b style={{ fontSize: 13.5 }}>{st.label}</b>
                            {st.detail ? (
                              <span className="muted" style={{ fontSize: 12.5, wordBreak: "break-word" }}>
                                {st.detail}
                              </span>
                            ) : null}
                          </div>
                        </div>
                        <div className="row wrap" style={{ gap: 6, flexShrink: 0 }}>
                          <span className={`pill ${stepPillClass(st.status)}`}>{st.status}</span>
                          {!deploying && bad && deploymentId ? (
                            <button
                              type="button"
                              className="small"
                              onClick={() => void handleRetrySteps([st.id])}
                            >
                              {tr("Retry step", "Thử lại bước")}
                            </button>
                          ) : null}
                        </div>
                      </div>

                      {!deploying && bad && deploymentId && (needsPermFix || needsTakeoverFix) ? (
                        <div className="pipeline-remediate">
                          {needsPermFix ? (
                            <>
                              <a
                                href={fullTemplateUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="btn tonal small"
                              >
                                {t("onboard.fixPermOpenTemplate")} ↗
                              </a>
                              <button
                                type="button"
                                className="small primary"
                                onClick={() =>
                                  setInlineTokenStepId((cur) => (cur === st.id ? null : st.id))
                                }
                              >
                                {t("onboard.fixPermUpdateRetry")}
                              </button>
                            </>
                          ) : null}
                          {needsTakeoverFix ? (
                            <button
                              type="button"
                              className="small primary"
                              onClick={() =>
                                void handleRetrySteps([st.id], {
                                  allowTakeover: true,
                                  allowCustomDomainTakeover: true,
                                })
                              }
                            >
                              {st.remediation?.label || t("onboard.fixTakeoverRetry")}
                            </button>
                          ) : null}
                        </div>
                      ) : null}

                      {!deploying && inlineTokenStepId === st.id ? (
                        <div className="row wrap" style={{ gap: 8, marginTop: 8 }}>
                          <input
                            type="password"
                            autoComplete="off"
                            aria-label={t("byoc.tokenLabel")}
                            placeholder={t("onboard.tokenPlaceholder")}
                            value={inlineTokenInput}
                            onChange={(e) => setInlineTokenInput(e.target.value)}
                            style={{ flex: "1 1 240px" }}
                          />
                          <button
                            type="button"
                            className="primary small"
                            disabled={inlineTokenInput.trim().length < 20}
                            onClick={() => void handleInlineTokenRetry(st.id)}
                          >
                            {t("onboard.fixPermUpdateRetry")}
                          </button>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}

            {effectiveAccessKey && !deploying ? (
              <div className="card-subtle stack" style={{ gap: 8 }}>
                <div className="row" style={{ gap: 8 }}>
                  <IconKey size={16} />
                  <b style={{ fontSize: 13.5 }}>{t("byoc.accessKeyTitle")}</b>
                </div>
                <div className="row wrap" style={{ gap: 8 }}>
                  <div className="pw-wrap" style={{ flex: "1 1 240px" }}>
                    <input
                      type={showAccessKey ? "text" : "password"}
                      readOnly
                      className="mono"
                      aria-label={t("byoc.accessKeyTitle")}
                      value={effectiveAccessKey}
                    />
                    <button
                      type="button"
                      className="pw-toggle"
                      aria-label={showAccessKey ? t("auth.hidePassword") : t("auth.showPassword")}
                      aria-pressed={showAccessKey}
                      onClick={() => setShowAccessKey((v) => !v)}
                    >
                      {showAccessKey ? <IconEyeOff size={18} /> : <IconEye size={18} />}
                    </button>
                  </div>
                  <CopyButton text={effectiveAccessKey} />
                </div>
              </div>
            ) : null}

            {!deploying ? (
              <div className="wizard-actions">
                <button type="button" className="ghost" onClick={() => setStep(2)}>
                  ← {t("onboard.adjustConfig")}
                </button>
                <div className="row wrap" style={{ gap: 8 }}>
                  {result && result.status !== "FAILED" ? (
                    <button type="button" className="tonal" onClick={() => setStep(4)}>
                      {tr("View summary", "Xem tóm tắt")} →
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="primary wizard-cta"
                    onClick={() => void handleDeploy()}
                  >
                    {t("onboard.retryDeploy")}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* STEP 4: Honest Completion & Access Key */}
        {step === 4 && result ? (
          <div className="wizard-card">
            {isPartial ? (
              <div
                className="banner warn"
                role="alert"
                style={{ flexDirection: "column", alignItems: "stretch", gap: 10 }}
              >
                <div className="row" style={{ gap: 10 }}>
                  <IconShieldAlert size={22} />
                  <h1 style={{ fontSize: 20, margin: 0 }}>
                    {tr("Deployment finished with partial issues", "Triển khai hoàn tất một phần")}
                  </h1>
                </div>
                <p style={{ margin: 0, fontSize: 13.5, fontWeight: 400 }}>
                  {tr(
                    "Some provisioning steps were blocked or failed. Review and retry them below before relying on every feature.",
                    "Một số bước cấp phát bị chặn hoặc lỗi. Hãy kiểm tra và thử lại bên dưới.",
                  )}
                </p>
                {failedOrBlockedSteps.length > 0 ? (
                  <ul className="record-list" style={{ margin: 0 }}>
                    {failedOrBlockedSteps.map((st) => (
                      <li key={st.id} className="row spread wrap" style={{ gap: 8 }}>
                        <span>
                          <b>{st.label}</b>: {st.detail}
                        </span>
                        <span className={`pill ${stepPillClass(st.status)}`}>{st.status}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                <div className="row wrap" style={{ gap: 8, marginTop: 4 }}>
                  {deploymentId && failedOrBlockedSteps.length > 0 ? (
                    <button
                      type="button"
                      className="small primary"
                      disabled={deploying}
                      onClick={() => void handleRetrySteps(failedOrBlockedSteps.map((s) => s.id))}
                    >
                      {tr("Retry failed steps", "Thử lại các bước lỗi")}
                    </button>
                  ) : null}
                  <button type="button" className="small ghost" onClick={() => setStep(3)}>
                    {tr("Back to Step 3", "Quay lại Bước 3")}
                  </button>
                </div>
              </div>
            ) : (
              <div className="celebrate-banner">
                <div className="row" style={{ gap: 10, color: "var(--ok)" }}>
                  <IconCheckCircle size={24} />
                  <h1 style={{ fontSize: 22, margin: 0 }}>{t("onboard.step4Heading")}</h1>
                </div>
                <p className="muted" style={{ margin: 0, fontSize: 14.5 }}>
                  {t("onboard.step4Sub", {
                    sec: Math.max(1, Math.round(result.durationMs / 1000)),
                  })}
                </p>
              </div>
            )}

            {result.primaryAlias ? (
              <div className="copy-address-box">
                <div className="stack" style={{ gap: 2 }}>
                  <span className="faint" style={{ fontSize: 12 }}>{t("onboard.primaryAddressPreview")}</span>
                  <code>{result.primaryAlias}</code>
                </div>
                <CopyButton text={result.primaryAlias} label={t("onboard.copyAddress")} />
              </div>
            ) : null}

            {/* Custom domain & workers.dev fallback URLs + live TLS badge */}
            {result.mailboxUrl || result.workersDevUrl ? (
              <div className="card-subtle stack" style={{ gap: 10 }}>
                <div className="row spread wrap" style={{ gap: 8 }}>
                  <span className="row wrap" style={{ gap: 8 }}>
                    <span className="faint" style={{ fontSize: 12.5 }}>
                      {t("onboard.tlsStatusLabel")}:
                    </span>
                    <span className={`pill ${tlsBadge.cls}`}>{t(tlsBadge.key)}</span>
                  </span>
                  {resultZoneId && effectiveStorageMode !== "EPHEMERAL" ? (
                    <button
                      type="button"
                      className="ghost small"
                      disabled={step4TlsLoading}
                      onClick={() => void refreshStep4Tls(resultZoneId)}
                    >
                      <IconRefresh size={13} />
                      <span>{step4TlsLoading ? t("common.working") : t("common.refresh")}</span>
                    </button>
                  ) : null}
                </div>
                {result.mailboxUrl ? (
                  <div className="row spread wrap" style={{ gap: 8 }}>
                    <div className="stack" style={{ gap: 2, minWidth: 0 }}>
                      <span className="faint" style={{ fontSize: 12 }}>
                        {tr("Mailbox URL (custom domain)", "URL hộp thư (tên miền riêng)")}
                      </span>
                      <code className="addr">{result.mailboxUrl}</code>
                    </div>
                    <div className="row wrap" style={{ gap: 6 }}>
                      <CopyButton text={result.mailboxUrl} small />
                      {isSafeHttpUrl(result.mailboxUrl) ? (
                        <a
                          href={result.mailboxUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn small ghost"
                        >
                          {tr("Open", "Mở")} ↗
                        </a>
                      ) : null}
                    </div>
                  </div>
                ) : null}
                {result.workersDevUrl ? (
                  <div className="row spread wrap" style={{ gap: 8 }}>
                    <div className="stack" style={{ gap: 2, minWidth: 0 }}>
                      <span className="faint" style={{ fontSize: 12 }}>
                        {tr(
                          "Fallback URL (workers.dev while TLS provisions)",
                          "URL dự phòng (workers.dev trong khi cấp TLS)",
                        )}
                      </span>
                      <code className="addr">{result.workersDevUrl}</code>
                    </div>
                    <div className="row wrap" style={{ gap: 6 }}>
                      <CopyButton text={result.workersDevUrl} small />
                      {isSafeHttpUrl(result.workersDevUrl) ? (
                        <a
                          href={result.workersDevUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn small ghost"
                        >
                          {tr("Open", "Mở")} ↗
                        </a>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* One-Time Owner Access Key */}
            {effectiveAccessKey ? (
              <div
                className={effectiveStorageMode === "EPHEMERAL" ? "banner warn" : "card-subtle stack"}
                style={{ flexDirection: "column", alignItems: "stretch", gap: 10 }}
              >
                <div className="row" style={{ gap: 8 }}>
                  <IconKey size={17} />
                  <b style={{ fontSize: 14 }}>
                    {tr("Owner Access Key (shown once)", "Khóa truy cập chủ sở hữu (chỉ hiện 1 lần)")}
                  </b>
                </div>
                <p style={{ margin: 0, fontSize: 13, fontWeight: 400 }}>
                  {effectiveStorageMode === "EPHEMERAL"
                    ? tr(
                        "Warning: In Zero-Retention mode, MailVault does not store this key. Leaving this page hides it permanently. Save it now.",
                        "Cảnh báo: Ở chế độ Không lưu trữ, MailVault không lưu khóa này. Rời khỏi trang sẽ ẩn khóa vĩnh viễn. Hãy lưu ngay.",
                      )
                    : tr(
                        "Save this key to sign in directly to your standalone mail node. It will not be shown again unless you rotate it.",
                        "Hãy lưu khóa này để đăng nhập trực tiếp vào nút mail độc lập của bạn. Khóa sẽ không hiển thị lại trừ khi bạn xoay khóa.",
                      )}
                </p>
                <div className="row wrap" style={{ gap: 8 }}>
                  <div className="pw-wrap" style={{ flex: "1 1 240px" }}>
                    <input
                      type={showAccessKey ? "text" : "password"}
                      readOnly
                      className="mono"
                      aria-label={tr("Owner Access Key", "Khóa truy cập chủ sở hữu")}
                      value={effectiveAccessKey}
                    />
                    <button
                      type="button"
                      className="pw-toggle"
                      aria-label={showAccessKey ? t("auth.hidePassword") : t("auth.showPassword")}
                      aria-pressed={showAccessKey}
                      onClick={() => setShowAccessKey((v) => !v)}
                    >
                      {showAccessKey ? <IconEyeOff size={18} /> : <IconEye size={18} />}
                    </button>
                  </div>
                  <CopyButton text={effectiveAccessKey} />
                  <button
                    type="button"
                    className="small tonal"
                    onClick={() => handleDownloadRecoveryKit(effectiveAccessKey, result, effectiveStorageMode)}
                  >
                    {tr("Download recovery kit (.txt)", "Tải bộ khôi phục (.txt)")}
                  </button>
                </div>
              </div>
            ) : null}

            {/* Primary & Secondary Launch Actions */}
            <div className="row wrap" style={{ gap: 12 }}>
              {effectiveStorageMode === "MANAGED" && (result.d1DatabaseId || activeSummary?.d1DatabaseId) ? (
                <button
                  type="button"
                  className="primary wizard-cta"
                  disabled={openingInbox}
                  onClick={() => void handleOpenInbox()}
                >
                  <IconSparkles size={17} />
                  <span>{openingInbox ? t("common.working") : `${t("onboard.openInboxNow")} →`}</span>
                </button>
              ) : null}
              {isSafeHttpUrl(result.mailboxUrl ?? result.workersDevUrl) ? (
                <a
                  href={(result.mailboxUrl ?? result.workersDevUrl)!}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`btn ${effectiveStorageMode === "EPHEMERAL" ? "primary wizard-cta" : ""}`}
                  style={{ minHeight: 48, padding: "0 22px" }}
                >
                  {t("onboard.openStandaloneNode")} ↗
                </a>
              ) : null}
              <Link to="/console/byoc" className="btn ghost">
                {t("console.title")}
              </Link>
            </div>

            {/* Live bidirectional test email probe (hidden in EPHEMERAL mode) */}
            {effectiveStorageMode !== "EPHEMERAL" && result.primaryAlias ? (
              <div className="card-subtle stack" style={{ gap: 10 }}>
                <div className="row spread wrap" style={{ gap: 8 }}>
                  <div className="stack" style={{ gap: 2 }}>
                    <b style={{ fontSize: 13.5 }}>
                      {tr("Verify live delivery", "Xác minh nhận email trực tiếp")}
                    </b>
                    <span className="muted" style={{ fontSize: 12.5 }}>
                      {t("onboard.probeBidirectionalDesc", { address: result.primaryAlias })}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="small tonal"
                    disabled={probeSending || probePolling}
                    onClick={() => void handleSendProbe()}
                  >
                    <IconSent size={14} />
                    <span>
                      {probeSending
                        ? tr("Sending...", "Đang gửi...")
                        : probePolling
                          ? tr("Waiting for arrival...", "Đang chờ email đến...")
                          : t("deliverability.probeBtn")}
                    </span>
                  </button>
                </div>

                <label className="row" style={{ gap: 8, fontSize: 12.5, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={probeAutoCleanup}
                    onChange={(e) => setProbeAutoCleanup(e.target.checked)}
                    style={{ width: "auto", minHeight: 0 }}
                  />
                  <span className="muted">{t("onboard.probeAutoCleanup")}</span>
                </label>

                {probePolling ? (
                  <Loading
                    label={tr(
                      "Checking your D1 mailbox every 2.5s (up to 60s)...",
                      "Đang kiểm tra hộp thư D1 mỗi 2,5 giây (tối đa 60 giây)...",
                    )}
                  />
                ) : null}
                {probe?.arrived ? (
                  <div className="banner ok stack" role="status" style={{ alignItems: "stretch", gap: 8 }}>
                    <div className="row spread wrap" style={{ gap: 8 }}>
                      <b>
                        {probe.latencyMs != null
                          ? t("onboard.probeVerifiedLatency", { ms: probe.latencyMs, to: probe.to })
                          : tr(
                              `Verified: test email arrived in your D1 inbox (${probe.to}).`,
                              `Đã xác minh: email thử đã tới hộp thư D1 của bạn (${probe.to}).`,
                            )}
                      </b>
                      {probe.authVerdict ? (
                        <span className={`pill ${authPillTone(probe.authVerdict)}`}>
                          {probe.authVerdict}
                        </span>
                      ) : null}
                    </div>
                    {probe.authResults ? (
                      <div className="row wrap" style={{ gap: 6 }}>
                        <span className={`pill ${authPillTone(probe.authResults.spf)}`}>
                          SPF: {probe.authResults.spf}
                        </span>
                        <span className={`pill ${authPillTone(probe.authResults.dkim)}`}>
                          DKIM: {probe.authResults.dkim}
                        </span>
                        <span className={`pill ${authPillTone(probe.authResults.dmarc)}`}>
                          DMARC: {probe.authResults.dmarc}
                        </span>
                      </div>
                    ) : null}
                    {probe.cleanedUp ? (
                      <span className="muted" style={{ fontSize: 12 }}>
                        {t("onboard.probeCleanedUp")}
                      </span>
                    ) : null}
                  </div>
                ) : probeTimedOut ? (
                  <div className="banner warn" role="status">
                    {tr(
                      "Test email was sent, but has not arrived after 60s. MX/Email Routing propagation can take a few minutes; click again to re-test.",
                      "Đã gửi email thử nhưng chưa thấy tới sau 60 giây. MX/Email Routing có thể mất vài phút để cập nhật; hãy bấm lại để kiểm tra.",
                    )}
                  </div>
                ) : null}
                {probeError ? <ErrorBanner message={probeError} /> : null}
              </div>
            ) : null}

            {/* Provisioning Receipt */}
            <div className="stack" style={{ gap: 10 }}>
              <b style={{ fontSize: 13.5 }}>{t("onboard.receiptTitle")}</b>
              <ul className="pipeline-list">
                {result.steps.map((st) => (
                  <li
                    key={st.id}
                    className={`pipeline-item${isStepDone(st.status) ? " is-done" : ""}`}
                  >
                    <div className="stack" style={{ gap: 2, minWidth: 0 }}>
                      <b style={{ fontSize: 13.5 }}>{st.label}</b>
                      <span className="muted" style={{ fontSize: 12.5, wordBreak: "break-word" }}>
                        {st.detail}
                      </span>
                    </div>
                    <div className="row wrap" style={{ gap: 6, flexShrink: 0 }}>
                      <span className={`pill ${stepPillClass(st.status)}`}>{st.status}</span>
                      {isStepBad(st.status) && deploymentId ? (
                        <button
                          type="button"
                          className="small"
                          disabled={deploying}
                          onClick={() => void handleRetrySteps([st.id])}
                        >
                          {tr("Retry step", "Thử lại bước")}
                        </button>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ) : null}
        </div>
      </div>
    </div>
  );
}
