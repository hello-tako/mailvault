import type {
  FleetDeployInput,
  FleetNode,
  FleetNodeHealthResult,
  FleetRelease,
  FleetRolloutInput,
  FleetRotateKeyInput,
  PublishFleetReleaseInput,
} from "@mailvault/shared";
import type { Env } from "../env";
import { AppError, badRequest, notFound } from "../lib/errors";
import { log } from "../lib/logging";
import { newId, nowIso, randomToken, sha256Hex } from "../lib/util";
import { byocNodeKeyAad, getValidByocToken } from "./cf-oauth";
import { decryptSecret, encryptSecret } from "./crypto";
import { BYOC_SOVEREIGN_WORKER_MJS, SOVEREIGN_WORKER_VERSION } from "./generated-sovereign-worker";

export { BYOC_SOVEREIGN_WORKER_MJS, SOVEREIGN_WORKER_VERSION };

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const DEFAULT_COMPAT_DATE = "2026-12-01";

interface ReleaseRow {
  version: string;
  channel: "stable" | "beta" | "canary";
  sha256: string;
  bundle_r2_key: string;
  size_bytes: number;
  changelog: string | null;
  published_at: string;
}

interface NodeRow {
  id: string;
  workspace_id: string;
  cf_account_id: string;
  worker_name: string;
  custom_domain: string | null;
  current_version: string | null;
  target_version: string | null;
  rollout_status: "IDLE" | "DEPLOYING" | "HEALTHY" | "FAILED";
  last_deployed_at: string | null;
  last_error: string | null;
  updated_at: string;
}

function toRelease(r: ReleaseRow): FleetRelease {
  return {
    version: r.version,
    channel: r.channel,
    sha256: r.sha256,
    sizeBytes: Number(r.size_bytes),
    changelog: r.changelog,
    publishedAt: r.published_at,
  };
}

function toNode(r: NodeRow): FleetNode {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    cfAccountId: r.cf_account_id,
    workerName: r.worker_name,
    customDomain: r.custom_domain,
    currentVersion: r.current_version,
    targetVersion: r.target_version,
    rolloutStatus: r.rollout_status,
    lastDeployedAt: r.last_deployed_at,
    lastError: r.last_error,
    updatedAt: r.updated_at,
  };
}

export async function listFleetReleases(db: D1Database): Promise<FleetRelease[]> {
  const { results } = await db
    .prepare(`SELECT * FROM fleet_releases ORDER BY published_at DESC LIMIT 30`)
    .all<ReleaseRow>();
  return (results ?? []).map(toRelease);
}

function decodeBase64Flexible(raw: string): Uint8Array {
  const normalized = raw.trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const bin = atob(normalized + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Cryptographically verifies an Ed25519 release signature over `${version}\n${sha256}`.
 * When `FLEET_RELEASE_PUBLIC_KEY` is configured, unsigned or tampered bundles are rejected.
 */
export async function verifyFleetReleaseSignature(
  publicKeyB64: string,
  signatureB64: string,
  version: string,
  sha256: string,
): Promise<boolean> {
  try {
    const pubBytes = decodeBase64Flexible(publicKeyB64);
    const sigBytes = decodeBase64Flexible(signatureB64);
    const key = await crypto.subtle.importKey(
      "raw",
      pubBytes,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const payload = new TextEncoder().encode(`${version}\n${sha256}`);
    return await crypto.subtle.verify("Ed25519", key, sigBytes, payload);
  } catch {
    return false;
  }
}

export async function publishFleetRelease(
  env: Env,
  input: PublishFleetReleaseInput,
): Promise<FleetRelease> {
  if (input.channel === "stable")
    throw badRequest("Publish a canary first and promote it after observation.");
  const src = input.scriptSource;
  if (!/\basync\s+fetch\s*\(|\bfetch\s*:\s*async\s*\(|\bfetch\s*\(/.test(src)) {
    throw badRequest("Fleet release bundle must export a fetch() handler.");
  }
  if (!/\basync\s+email\s*\(|\bemail\s*:\s*async\s*\(|\bemail\s*\(/.test(src)) {
    throw badRequest(
      "Fleet release bundle must export an email() handler so customer mail is not lost.",
    );
  }
  if (!/OWNER_ACCESS_KEY/.test(src)) {
    throw badRequest("Fleet release bundle must enforce OWNER_ACCESS_KEY authentication.");
  }
  const bytes = new TextEncoder().encode(src);
  const hash = await sha256Hex(bytes);
  const configuredPubKey = env.FLEET_RELEASE_PUBLIC_KEY?.trim();
  if (configuredPubKey) {
    if (!input.signature) {
      throw badRequest("Signed fleet release required: missing Ed25519 signature.");
    }
    const valid = await verifyFleetReleaseSignature(configuredPubKey, input.signature, input.version, hash);
    if (!valid) {
      throw badRequest("Invalid fleet release signature.");
    }
  }

  const key = `fleet/releases/${input.version}/${hash}.mjs`;
  const now = nowIso();

  await env.MAIL_BUCKET.put(key, bytes, {
    httpMetadata: { contentType: "application/javascript+module" },
    customMetadata: { version: input.version, sha256: hash, channel: input.channel },
  });

  const published = await env.DB.prepare(
    `INSERT INTO fleet_releases (version, channel, sha256, bundle_r2_key, size_bytes, changelog, published_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(version) DO NOTHING RETURNING version`,
  )
    .bind(input.version, input.channel, hash, key, bytes.byteLength, input.changelog ?? null, now)
    .first();
  if (!published)
    throw new AppError(
      409,
      "VERSION_EXISTS",
      "Publish a new version instead of overwriting a release.",
    );

  return {
    version: input.version,
    channel: input.channel,
    sha256: hash,
    sizeBytes: bytes.byteLength,
    changelog: input.changelog ?? null,
    publishedAt: now,
  };
}

export async function getWorkspaceFleetNode(
  db: D1Database,
  workspaceId: string,
): Promise<FleetNode | null> {
  const row = await db
    .prepare(`SELECT * FROM fleet_nodes WHERE workspace_id = ?1`)
    .bind(workspaceId)
    .first<NodeRow>();
  return row ? toNode(row) : null;
}

export async function listFleetNodes(db: D1Database, limit = 100): Promise<FleetNode[]> {
  const { results } = await db
    .prepare(`SELECT * FROM fleet_nodes ORDER BY updated_at DESC LIMIT ?1`)
    .bind(Math.min(Math.max(limit, 1), 200))
    .all<NodeRow>();
  return (results ?? []).map(toNode);
}

async function loadReleaseBundle(
  env: Env,
  requestedVersion?: string,
  rollout = false,
): Promise<{ version: string; sha256: string; scriptSource: string }> {
  const row = requestedVersion
    ? await env.DB.prepare(`SELECT * FROM fleet_releases WHERE version = ?1`)
        .bind(requestedVersion)
        .first<ReleaseRow>()
    : await env.DB.prepare(
        `SELECT * FROM fleet_releases WHERE channel = 'stable' ORDER BY published_at DESC LIMIT 1`,
      ).first<ReleaseRow>();

  if (
    !rollout &&
    (row
      ? row.channel !== "stable"
      : await env.DB.prepare("SELECT 1 FROM fleet_releases WHERE version=? AND channel<>'stable'")
          .bind(SOVEREIGN_WORKER_VERSION)
          .first())
  ) {
    throw new AppError(409, "CANARY_HOLD", "This version is restricted to the rollout cohort.");
  }
  if (!row) {
    if (requestedVersion && requestedVersion !== SOVEREIGN_WORKER_VERSION) {
      throw notFound(`Fleet release ${requestedVersion} not found.`);
    }
    const bytes = new TextEncoder().encode(BYOC_SOVEREIGN_WORKER_MJS);
    return {
      version: SOVEREIGN_WORKER_VERSION,
      sha256: await sha256Hex(bytes),
      scriptSource: BYOC_SOVEREIGN_WORKER_MJS,
    };
  }

  const obj = await env.MAIL_BUCKET.get(row.bundle_r2_key);
  if (!obj) {
    throw new AppError(500, "BUNDLE_MISSING", `Signed bundle for ${row.version} is missing in R2.`);
  }
  const rawBytes = new Uint8Array(await obj.arrayBuffer());
  const actualHash = await sha256Hex(rawBytes);
  if (actualHash !== row.sha256) {
    throw new AppError(
      500,
      "BUNDLE_INTEGRITY_FAILED",
      `Checksum mismatch for fleet release ${row.version}; refusing upload.`,
    );
  }
  return {
    version: row.version,
    sha256: actualHash,
    scriptSource: new TextDecoder().decode(rawBytes),
  };
}

/**
 * Upload a signed Cloudflare Workers ES Module bundle directly to a customer's Cloudflare
 * account using the Cloudflare Workers Scripts multipart API (`PUT /workers/scripts/:name`).
 */
export async function deployWorkerBundleToCustomer(
  env: Env,
  workspaceId: string,
  input: FleetDeployInput & {
    ownerAccessKey?: string;
    rollout?: boolean;
    zoneId?: string;
    attachR2?: boolean;
    isDataPlaneOwner?: boolean;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<{
  node: FleetNode;
  version: string;
  sha256: string;
  scriptUploaded: boolean;
  customDomainAttached: boolean;
  customDomainError: string | null;
  oneTimeAccessKey?: string | null;
}> {
  const conn = await env.DB.prepare(
    `SELECT cf_account_id, storage_mode, encrypted_token, d1_database_id, r2_ready, custom_domain, zone_id FROM byoc_connections WHERE workspace_id = ?1`,
  )
    .bind(workspaceId)
    .first<{
      cf_account_id: string;
      storage_mode?: string | null;
      encrypted_token: string | null;
      d1_database_id?: string | null;
      r2_ready?: number | null;
      custom_domain?: string | null;
      zone_id?: string | null;
    }>();

  let token = input.apiToken?.trim() ?? "";
  if (!token) {
    token = (await getValidByocToken(env, workspaceId, fetchImpl)) ?? "";
  }
  if (!token) {
    throw badRequest(
      "No Cloudflare API token available. Connect a Managed BYOC token or provide an ephemeral apiToken.",
    );
  }

  const accountId = input.accountId?.trim() || conn?.cf_account_id || "";
  if (!accountId || !/^[a-f0-9]{32}$/i.test(accountId)) {
    throw badRequest(
      "A valid 32-character Cloudflare accountId is required to deploy Worker bundle.",
    );
  }

  const workerName = input.workerName || "mail-vault";
  const hostAccount = env.CF_ACCOUNT_ID?.trim().toLowerCase();
  const hostWorker = (env.MAIL_WORKER_NAME?.trim() || "mail-vault").toLowerCase();
  if (hostAccount && accountId.toLowerCase() === hostAccount) {
    if (!input.isDataPlaneOwner) {
      throw new AppError(
        403,
        "HOST_ACCOUNT_FORBIDDEN",
        "Cannot deploy a BYOC Worker into the platform host account.",
      );
    }
    if (workerName.toLowerCase() === hostWorker) {
      throw new AppError(
        403,
        "SELF_OVERWRITE_FORBIDDEN",
        `Refusing to overwrite the active platform control-plane Worker "${hostWorker}".`,
      );
    }
  }

  const bundle = await loadReleaseBundle(env, input.version, input.rollout);
  const now = nowIso();

  await env.DB.prepare(
    `INSERT INTO fleet_nodes (
       id, workspace_id, cf_account_id, worker_name, custom_domain, target_version,
       rollout_status, created_at, updated_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'DEPLOYING', ?7, ?7)
     ON CONFLICT(workspace_id) DO UPDATE SET
       cf_account_id = excluded.cf_account_id,
       worker_name = excluded.worker_name,
       custom_domain = COALESCE(excluded.custom_domain, fleet_nodes.custom_domain),
       target_version = excluded.target_version,
       rollout_status = 'DEPLOYING',
       last_error = NULL,
       updated_at = excluded.updated_at`,
  )
    .bind(
      newId(),
      workspaceId,
      accountId,
      workerName,
      input.customDomain ?? null,
      bundle.version,
      now,
    )
    .run();

  const shouldBindR2 = input.attachR2 !== undefined ? input.attachR2 : Boolean(conn?.r2_ready);
  const effectiveD1Id = input.d1DatabaseId ?? conn?.d1_database_id ?? undefined;
  const bindings: Array<Record<string, unknown>> = [
    { type: "ai", name: "AI" },
    { type: "send_email", name: "EMAIL" },
    { type: "plain_text", name: "MAIL_WORKER_NAME", text: workerName },
    { type: "plain_text", name: "MAILVAULT_BUNDLE_VERSION", text: bundle.version },
    { type: "plain_text", name: "MAILVAULT_BUNDLE_SHA256", text: bundle.sha256 },
  ];
  if (shouldBindR2) {
    bindings.unshift({
      type: "r2_bucket",
      name: "MAIL_BUCKET",
      bucket_name: input.r2BucketName || "mail-vault-storage",
    });
  }
  if (effectiveD1Id) {
    bindings.push({ type: "d1", name: "DB", id: effectiveD1Id });
  }
  const rotatedNewKey =
    input.rotateAccessKey && !input.ownerAccessKey?.trim() ? randomToken(24) : null;
  const effectiveOwnerAccessKey = input.ownerAccessKey?.trim() || rotatedNewKey || null;
  if (effectiveOwnerAccessKey) {
    bindings.push({ type: "secret_text", name: "OWNER_ACCESS_KEY", text: effectiveOwnerAccessKey });
  }

  const metadata: Record<string, unknown> = {
    main_module: "worker.mjs",
    compatibility_date: DEFAULT_COMPAT_DATE,
    compatibility_flags: ["nodejs_compat"],
    bindings,
    observability: {
      enabled: true,
      redact_query_string: true,
      logs: { enabled: true, invocation_logs: true },
      traces: { enabled: true },
    },
  };
  if (!effectiveOwnerAccessKey) {
    // Preserve existing OWNER_ACCESS_KEY secret_text bindings when re-deploying without rotation.
    metadata.keep_bindings = ["secret_text"];
  }

  const form = new FormData();
  form.append(
    "metadata",
    new Blob([JSON.stringify(metadata)], { type: "application/json" }),
    "metadata.json",
  );
  form.append(
    "worker.mjs",
    new Blob([bundle.scriptSource], { type: "application/javascript+module" }),
    "worker.mjs",
  );

  const uploadRes = await fetchImpl(
    `${CF_API_BASE}/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(workerName)}`,
    {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(30_000),
    },
  );
  const uploadJson = (await uploadRes.json().catch(() => null)) as {
    success?: boolean;
    errors?: Array<{ message?: string }>;
  } | null;

  if (!uploadRes.ok || uploadJson?.success !== true) {
    const errMsg =
      uploadJson?.errors?.[0]?.message ?? `Cloudflare Workers upload HTTP ${uploadRes.status}`;
    await env.DB.prepare(
      `UPDATE fleet_nodes SET rollout_status = 'FAILED', last_error = ?2, updated_at = ?3 WHERE workspace_id = ?1`,
    )
      .bind(workspaceId, errMsg.slice(0, 500), nowIso())
      .run();
    throw new AppError(502, "CF_WORKER_UPLOAD_FAILED", errMsg);
  }

  let customDomainAttached = false;
  let customDomainError: string | null = null;
  if (input.customDomain?.trim()) {
    const domainPayload: Record<string, unknown> = {
      hostname: input.customDomain.trim().toLowerCase(),
      service: workerName,
    };
    if (input.zoneId?.trim()) {
      domainPayload.zone_id = input.zoneId.trim();
    }
    const domRes = await fetchImpl(
      `${CF_API_BASE}/accounts/${encodeURIComponent(accountId)}/workers/domains`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(domainPayload),
        signal: AbortSignal.timeout(15_000),
      },
    ).catch((err: unknown) => {
      customDomainError = err instanceof Error ? err.message : "network error";
      return null;
    });
    if (domRes) {
      const domJson = (await domRes.json().catch(() => null)) as {
        success?: boolean;
        errors?: Array<{ message?: string }>;
      } | null;
      customDomainAttached = Boolean(domRes.ok && domJson?.success === true);
      if (!customDomainAttached) {
        customDomainError = domJson?.errors?.[0]?.message ?? `HTTP ${domRes.status}`;
      }
    }
  }

  if (
    input.rotateAccessKey &&
    effectiveOwnerAccessKey &&
    conn &&
    conn.storage_mode !== "EPHEMERAL"
  ) {
    const encryptedKey = await encryptSecret(
      env,
      effectiveOwnerAccessKey,
      byocNodeKeyAad(workspaceId),
    );
    await env.DB.prepare(
      `UPDATE byoc_connections SET encrypted_node_key = ?2, updated_at = ?3 WHERE workspace_id = ?1`,
    )
      .bind(workspaceId, encryptedKey, nowIso())
      .run();
  }

  const finished = nowIso();
  const domainFailed = Boolean(input.customDomain?.trim() && !customDomainAttached);
  await env.DB.prepare(
    `UPDATE fleet_nodes
        SET current_version = ?2, target_version = ?2, rollout_status = ?4,
            last_deployed_at = ?3, last_error = ?5, updated_at = ?3
      WHERE workspace_id = ?1`,
  )
    .bind(
      workspaceId,
      bundle.version,
      finished,
      domainFailed ? "FAILED" : "HEALTHY",
      domainFailed ? (customDomainError ?? "Custom domain attachment failed").slice(0, 500) : null,
    )
    .run();

  const node = (await getWorkspaceFleetNode(env.DB, workspaceId))!;
  log.info("fleet_worker_bundle_deployed", {
    workspaceId,
    accountId,
    workerName,
    version: bundle.version,
    customDomainAttached,
    customDomainError,
    rotatedAccessKey: Boolean(input.rotateAccessKey && effectiveOwnerAccessKey),
  });
  return {
    node,
    version: bundle.version,
    sha256: bundle.sha256,
    scriptUploaded: true,
    customDomainAttached,
    customDomainError,
    ...(input.rotateAccessKey && effectiveOwnerAccessKey
      ? { oneTimeAccessKey: effectiveOwnerAccessKey }
      : {}),
  };
}

/**
 * Live health probe against the workspace's deployed Sovereign Worker (`GET https://<node>/api/health`).
 */
export async function checkFleetNodeHealth(
  env: Env,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<FleetNodeHealthResult> {
  const [node, conn, latestStable] = await Promise.all([
    getWorkspaceFleetNode(env.DB, workspaceId),
    env.DB.prepare(
      `SELECT custom_domain, workers_dev_url FROM byoc_connections WHERE workspace_id = ?1 LIMIT 1`,
    )
      .bind(workspaceId)
      .first<{
        custom_domain: string | null;
        workers_dev_url: string | null;
      }>()
      .catch(() => null),
    env.DB.prepare(
      `SELECT version, changelog FROM fleet_releases WHERE channel = 'stable' ORDER BY published_at DESC LIMIT 1`,
    )
      .first<{ version: string; changelog: string | null }>()
      .catch(() => null),
  ]);

  const latestVersion = latestStable?.version ?? SOVEREIGN_WORKER_VERSION;
  const changelog = latestStable?.changelog ?? null;
  const customDomain = (node?.customDomain || conn?.custom_domain || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  const workersDevUrl = (conn?.workers_dev_url || "").trim().replace(/\/+$/, "");

  const primaryUrl = customDomain ? `https://${customDomain}` : workersDevUrl || null;
  const fallbackUrl =
    customDomain && workersDevUrl && workersDevUrl !== primaryUrl ? workersDevUrl : null;

  const emptyBindings = { d1: false, r2: false, ai: false, email: false };
  if (!primaryUrl) {
    return {
      reachable: false,
      tlsOk: false,
      url: null,
      version: null,
      latestVersion,
      updateAvailable: false,
      changelog,
      bindings: emptyBindings,
      error: "No Sovereign Worker endpoint configured for this workspace.",
    };
  }

  type Bindings = Partial<FleetNodeHealthResult["bindings"]>;
  type HealthPayload = Bindings & { service?: string; ok?: boolean; version?: string; bindings?: Bindings };

  const probeOrigin = async (
    origin: string,
  ): Promise<{ ok: boolean; payload: HealthPayload | null; error: string | null }> => {
    try {
      const res = await fetchImpl(`${origin}/api/health`, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => null);
        return { ok: false, payload: null, error: `HTTP ${res.status}` };
      }
      const payload = (await res.json().catch(() => null)) as HealthPayload | null;
      // Older nodes report nested bindings and omit the service name.
      if (
        payload?.ok !== true ||
        (payload.service !== undefined && payload.service !== "mailvault-sovereign") ||
        typeof payload.version !== "string" ||
        !payload.version.trim()
      ) return { ok: false, payload: null, error: "Invalid health payload" };
      const ok = (payload.bindings ?? payload).d1 === true;
      return { ok, payload, error: ok ? null : "D1 binding unavailable" };
    } catch (err) {
      return {
        ok: false,
        payload: null,
        error: err instanceof Error ? err.message : "Unreachable",
      };
    }
  };

  const primary = await probeOrigin(primaryUrl);
  const fallback = !primary.ok && fallbackUrl ? await probeOrigin(fallbackUrl) : null;
  const { ok, payload } = fallback?.ok ? fallback : primary;
  const bindings = payload?.bindings ?? payload;
  // The deployment ledger tracks uploads. Only live probes can attest the running version.
  const liveVersion = payload?.version?.trim() ?? null;

  return {
    reachable: ok,
    // A valid health document proves the HTTPS endpoint responded. D1 health is
    // reported separately in `reachable` and `bindings.d1`.
    tlsOk: Boolean(primary.payload),
    url: fallback?.ok ? fallbackUrl : primaryUrl,
    version: liveVersion,
    latestVersion,
    updateAvailable: ok && liveVersion !== latestVersion,
    changelog,
    bindings: {
      d1: bindings?.d1 === true,
      r2: bindings?.r2 === true,
      ai: bindings?.ai === true,
      email: bindings?.email === true,
    },
    ...(primary.error ? { error: primary.error } : {}),
  };
}

/**
 * Cleanly rotates OWNER_ACCESS_KEY on the customer's Sovereign Worker and updates the
 * encrypted host secret so MailVault's live mailbox proxy continues working seamlessly.
 */
export async function rotateFleetNodeAccessKey(
  env: Env,
  workspaceId: string,
  input: FleetRotateKeyInput & { isDataPlaneOwner?: boolean } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{
  rotated: boolean;
  workerName: string;
  version: string;
  oneTimeAccessKey: string;
  node: FleetNode;
}> {
  const [node, conn] = await Promise.all([
    getWorkspaceFleetNode(env.DB, workspaceId),
    env.DB.prepare(
      `SELECT cf_account_id, worker_name, d1_database_id, r2_ready, custom_domain, zone_id
         FROM byoc_connections
        WHERE workspace_id = ?1 LIMIT 1`,
    )
      .bind(workspaceId)
      .first<{
        cf_account_id: string;
        worker_name: string | null;
        d1_database_id: string | null;
        r2_ready: number | null;
        custom_domain: string | null;
        zone_id: string | null;
      }>(),
  ]);

  const workerName =
    input.workerName?.trim() || node?.workerName || conn?.worker_name || "mail-vault";
  const newKey = randomToken(24);
  const report = await deployWorkerBundleToCustomer(
    env,
    workspaceId,
    {
      workerName,
      apiToken: input.apiToken,
      accountId: node?.cfAccountId || conn?.cf_account_id || undefined,
      d1DatabaseId: conn?.d1_database_id ?? undefined,
      r2BucketName: "mail-vault-storage",
      attachR2: Boolean(conn?.r2_ready),
      rotateAccessKey: true,
      ownerAccessKey: newKey,
      isDataPlaneOwner: input.isDataPlaneOwner,
    },
    fetchImpl,
  );

  return {
    rotated: true,
    workerName,
    version: report.version,
    oneTimeAccessKey: report.oneTimeAccessKey ?? newKey,
    node: report.node,
  };
}

/**
 * Operator-controlled rollout upgrades managed BYOC customer Worker nodes in bounded batches,
 * isolating per-customer failures so one revoked token never stalls the fleet rollout.
 */
export async function runRollingFleetUpgrade(
  env: Env,
  input: FleetRolloutInput,
  fetchImpl: typeof fetch = fetch,
  operator = "system",
): Promise<{
  targetVersion: string;
  dryRun: boolean;
  candidates: number;
  upgraded: string[];
  failed: Array<{ workspaceId: string; error: string }>;
}> {
  const db = env.DB;
  const version = input.targetVersion;
  const stage = input.stage ?? 0;
  const release = await db
    .prepare("SELECT channel,sha256 FROM fleet_releases WHERE version=?")
    .bind(version)
    .first<{ channel: string; sha256: string }>();
  if (!release) throw notFound("Publish this version before rollout.");
  const now = nowIso();
  const gate = await db
    .prepare("SELECT * FROM fleet_canary WHERE version=?")
    .bind(version)
    .first<{ stage: number; completed_at: string | null; bundle_hash: string }>();
  const hold = () =>
    new AppError(
      409,
      "CANARY_HOLD",
      "Complete the current stage and observe it for 24 hours before promotion.",
    );
  if (gate?.stage === -1 && stage !== -1) throw hold();
  // A damaged candidate in R2 must not prevent restoration of a verified previous release.
  if (stage !== -1) await loadReleaseBundle(env, version, true);
  const eligible = `SELECT n.workspace_id,n.current_version AS previous,w.mode,
      ROW_NUMBER() OVER (PARTITION BY w.mode ORDER BY n.workspace_id) AS position,
      COUNT(*) OVER (PARTITION BY w.mode) AS population
      FROM fleet_nodes n JOIN byoc_connections c ON c.workspace_id=n.workspace_id AND c.cf_account_id=n.cf_account_id
      JOIN workspaces w ON w.id=n.workspace_id
      LEFT JOIN workspace_subscriptions s ON s.workspace_id=w.id
      WHERE c.storage_mode='MANAGED' AND c.encrypted_token IS NOT NULL
        AND n.current_version IS NOT NULL AND n.current_version<>?1 AND n.rollout_status='HEALTHY'
        AND (w.mode='SELF_HOSTED' OR (s.plan IN ('PRO','TEAM','AGENCY') AND s.status IN ('ACTIVE','TRIALING')
          AND (s.current_period_end IS NULL OR s.current_period_end>?2)))`;
  const cohort = `SELECT ?1 AS version,workspace_id,previous,CASE WHEN mode='SELF_HOSTED' THEN 0
    WHEN position*100<=population*5 THEN 5 WHEN position*100<=population*25 THEN 25 ELSE 100 END AS stage
    FROM (${eligible})`;
  if (!gate) {
    if (stage !== 0 || release.channel === "stable") throw hold();
    if (!input.dryRun) {
      const internal = await db
        .prepare(`SELECT 1 FROM (${cohort}) WHERE stage=0`)
        .bind(version, now)
        .first();
      if (!internal)
        throw new AppError(409, "NO_INTERNAL", "Connect an internal test workspace first.");
      await db.batch([
        db
          .prepare(
            "INSERT INTO fleet_canary(version,bundle_hash,stage,started_at,operator) VALUES(?,?,0,?,?)",
          )
          .bind(version, release.sha256, now, operator),
        db
          .prepare(`INSERT INTO fleet_cohort(version,workspace_id,previous,stage) ${cohort}`)
          .bind(version, now),
      ]);
    }
  } else {
    if (stage !== -1 && gate.bundle_hash !== release.sha256) throw hold();
    const finalize = stage === 100 && gate.stage === 100 && gate.completed_at !== null;
    const advancing = stage !== -1 && (stage !== gate.stage || finalize);
    const next = [0, 5, 25, 100][[0, 5, 25, 100].indexOf(gate.stage) + 1];
    if (
      advancing &&
      (gate.stage === -1 ||
        (!finalize && next !== stage) ||
        !gate.completed_at ||
        !(Date.parse(gate.completed_at) <= Date.now() - 86_400_000))
    )
      throw hold();

    // Recheck the observed cohort in the same statement as promotion. An upload failure,
    // disconnected node or manual version change invalidates the observation window.
    const observed = `EXISTS (SELECT 1 FROM fleet_cohort WHERE version=?1 AND stage=0)
      AND NOT EXISTS (
        SELECT 1 FROM fleet_cohort g LEFT JOIN fleet_nodes n ON n.workspace_id=g.workspace_id
        LEFT JOIN byoc_connections c ON c.workspace_id=n.workspace_id AND c.cf_account_id=n.cf_account_id
        WHERE g.version=?1 AND g.stage<=?2 AND (n.current_version IS NOT ?1 OR n.rollout_status IS NOT 'HEALTHY'
          OR c.storage_mode IS NOT 'MANAGED' OR c.encrypted_token IS NULL))`;
    if (!input.dryRun && stage === -1 && gate.stage !== -1) {
      await db.batch([
        db
          .prepare(
            "UPDATE fleet_canary SET stage=-1,started_at=?,completed_at=NULL,operator=? WHERE version=?",
          )
          .bind(now, operator, version),
        db.prepare("UPDATE fleet_releases SET channel='canary' WHERE version=?").bind(version),
      ]);
    } else if (advancing) {
      const ready = `EXISTS (SELECT 1 FROM fleet_canary WHERE version=?1 AND stage=?2 AND completed_at=?3) AND ${observed}`;
      const args = [version, gate.stage, gate.completed_at] as const;
      const ok = input.dryRun
        ? await db
            .prepare(`SELECT 1 WHERE ${ready}`)
            .bind(...args)
            .first()
        : finalize
          ? await db
              .prepare(
                `UPDATE fleet_releases SET channel='stable',
              published_at=CASE WHEN channel='stable' THEN published_at ELSE ?4 END
              WHERE version=?1 AND ${ready} RETURNING version`,
              )
              .bind(...args, now)
              .first()
          : await db
              .prepare(
                `UPDATE fleet_canary SET stage=?4,started_at=?5,completed_at=NULL,operator=?6
              WHERE version=?1 AND ${ready} RETURNING stage`,
              )
              .bind(...args, stage, now, operator)
              .first();
      if (!ok) {
        if (!input.dryRun)
          await db
            .prepare(
              `UPDATE fleet_canary SET completed_at=NULL
          WHERE version=?1 AND stage=?2 AND completed_at=?3 AND NOT (${observed})`,
            )
            .bind(...args)
            .run();
        throw hold();
      }
    }
  }
  const candidates = !gate && input.dryRun ? cohort : "SELECT * FROM fleet_cohort WHERE version=?1";
  const pending = `FROM (${candidates}) g JOIN fleet_nodes n ON n.workspace_id=g.workspace_id
    JOIN byoc_connections c ON c.workspace_id=n.workspace_id AND c.cf_account_id=n.cf_account_id
    JOIN workspaces w ON w.id=n.workspace_id LEFT JOIN workspace_subscriptions s ON s.workspace_id=w.id
    WHERE CASE WHEN ?3=-1 THEN n.current_version=?1 OR (n.current_version=g.previous AND n.rollout_status='FAILED' AND n.target_version=g.previous)
      ELSE g.stage<=?3 AND (n.current_version IS NOT ?1 OR n.rollout_status<>'HEALTHY') END
      AND c.storage_mode='MANAGED' AND c.encrypted_token IS NOT NULL
      AND (?3=-1 OR w.mode='SELF_HOSTED' OR (s.plan IN ('PRO','TEAM','AGENCY') AND s.status IN ('ACTIVE','TRIALING')
        AND (s.current_period_end IS NULL OR s.current_period_end>?2)))`;
  const { results } = await db
    .prepare(
      `SELECT n.workspace_id,n.cf_account_id,n.worker_name,n.custom_domain,n.current_version,
      c.d1_database_id,c.r2_ready,c.encrypted_node_key,c.zone_id,g.previous
      ${pending} ORDER BY n.workspace_id LIMIT ?4`,
    )
    .bind(version, now, stage, input.batchSize)
    .all<{
      workspace_id: string;
      previous: string;
      cf_account_id: string;
      worker_name: string;
      custom_domain: string | null;
      current_version: string | null;
      d1_database_id: string | null;
      r2_ready: number | null;
      encrypted_node_key: string | null;
      zone_id: string | null;
    }>();

  const targets = results ?? [];
  if (input.dryRun) {
    return {
      targetVersion: input.targetVersion,
      dryRun: true,
      candidates: targets.length,
      upgraded: targets.map((t) => t.workspace_id),
      failed: [],
    };
  }

  const upgraded: string[] = [];
  const failed: Array<{ workspaceId: string; error: string }> = [];

  if (targets.length)
    await db
      .prepare("UPDATE fleet_canary SET completed_at=NULL WHERE version=? AND stage=?")
      .bind(version, stage)
      .run();
  for (const target of targets) {
    try {
      let ownerAccessKey: string | undefined;
      if (target.encrypted_node_key) {
        // Abort upgrading this node instead of deploying without OWNER_ACCESS_KEY if decryption fails.
        ownerAccessKey = await decryptSecret(
          env,
          target.encrypted_node_key,
          byocNodeKeyAad(target.workspace_id),
        );
      }
      if (stage !== -1) {
        if (target.current_version !== target.previous && target.current_version !== version)
          throw hold();
        await loadReleaseBundle(env, target.previous);
      }
      const active = await db
        .prepare("SELECT 1 FROM fleet_canary WHERE version=? AND stage=?")
        .bind(version, stage)
        .first();
      if (!active) throw hold();
      const deployed = await deployWorkerBundleToCustomer(
        env,
        target.workspace_id,
        {
          version: stage === -1 ? target.previous : version,
          rollout: stage !== -1,
          workerName: target.worker_name,
          accountId: target.cf_account_id,
          ...(target.custom_domain ? { customDomain: target.custom_domain } : {}),
          ...(target.zone_id ? { zoneId: target.zone_id } : {}),
          ...(target.d1_database_id ? { d1DatabaseId: target.d1_database_id } : {}),
          ...(ownerAccessKey ? { ownerAccessKey } : {}),
          attachR2: Boolean(target.r2_ready),
          r2BucketName: "mail-vault-storage",
        },
        fetchImpl,
      );
      if (deployed.node.rolloutStatus !== "HEALTHY")
        throw new Error("Deployment needs inspection.");
      upgraded.push(target.workspace_id);
    } catch (err) {
      failed.push({
        workspaceId: target.workspace_id,
        error: err instanceof Error ? err.message : "upgrade failed",
      });
    }
  }

  if (!failed.length)
    await db
      .prepare(
        `UPDATE fleet_canary SET completed_at=COALESCE(completed_at,?4)
    WHERE version=?1 AND stage=?3 AND NOT EXISTS(SELECT 1 ${pending})`,
      )
      .bind(version, now, stage, nowIso())
      .run();
  return {
    targetVersion: input.targetVersion,
    dryRun: false,
    candidates: targets.length,
    upgraded,
    failed,
  };
}
