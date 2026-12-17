#!/usr/bin/env node
/**
 * MailVault Unified Idempotent Cloudflare Infrastructure-as-Code (IaC) CLI.
 *
 * Reads `apps/worker/wrangler.jsonc` as the single declarative source of truth and
 * plans, applies (in strict dependency order), or health-checks all required Cloudflare
 * resources: D1 + migrations, R2 buckets (including backups), KV namespaces (if declared),
 * Queues + DLQs (DLQs first), Vectorize indexes, Durable Objects, Workers deployment,
 * Custom Domains & portal route note, Email Routing + catch-all rules, mail DNS records
 * (MX, SPF, DKIM, DMARC), Email Sending queue subscriptions, and required Worker secrets
 * (presence only — NEVER reads, stores, or prints raw secret values).
 *
 * Safety defaults:
 *   - Default mode is `--mode=plan` (strictly read-only; any mutating HTTP method throws).
 *   - Use `--offline-plan` to inspect the full ordered blueprint with no API token.
 *   - `--mode=apply` against `production` requires explicit `--confirm-production`.
 *   - Conflicting foreign MX or catch-all rules are marked `blocked` unless `--allow-takeover`.
 *   - Worker deployment inside `apply` only runs when `--deploy-worker` is explicitly passed.
 *
 * Usage:
 *   pnpm infra:plan --offline-plan
 *   CLOUDFLARE_API_TOKEN=... pnpm infra:plan
 *   CLOUDFLARE_API_TOKEN=... pnpm infra:apply -- --confirm-production [--apply-migrations] [--deploy-worker]
 *   pnpm infra:health
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CF_API = "https://api.cloudflare.com/client/v4";
const WRANGLER_VERSION = "4.160.0";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_CONFIG = join(REPO_ROOT, "apps/worker/wrangler.jsonc");

const CLOUDFLARE_MX_HOSTS = new Set([
  "route1.mx.cloudflare.net",
  "route2.mx.cloudflare.net",
  "route3.mx.cloudflare.net",
]);

export const SECRET_CATALOG = [
  { name: "CLOUDFLARE_API_TOKEN", required: true, scope: "core", note: "Watchdog + domain provisioning API token" },
  { name: "ENCRYPTION_MASTER_KEY", required: true, scope: "core", note: "32+ byte secret for AES-256-GCM BYOC/AI vault" },
  { name: "ALLOWED_EMAILS", required: true, scope: "core", note: "Comma-separated owner email allowlist (PII var)" },
  { name: "DOMAIN_DENYLIST", required: false, scope: "core", note: "Comma-separated domains excluded from mutation" },
  { name: "VAPID_PRIVATE_KEY", required: false, scope: "core", note: "EC P-256 JWK for Web Push notifications" },
  { name: "GOOGLE_CLIENT_ID", required: false, scope: "saas", note: "Google OAuth 2.0 Web Client ID" },
  { name: "GOOGLE_CLIENT_SECRET", required: false, scope: "saas", note: "Google OAuth 2.0 Web Client Secret" },
  { name: "DODO_PAYMENTS_API_KEY", required: false, scope: "billing", note: "Dodo Payments API key" },
  { name: "DODO_PAYMENTS_WEBHOOK_SECRET", required: false, scope: "billing", note: "Dodo Standard Webhooks signing secret" },
  { name: "FPT_AI_API_KEY", required: false, scope: "ai", note: "FPT AI Factory (DeepSeek-V4.1-Flash) key" },
  { name: "TYPESAFE_API_KEY", required: false, scope: "ai", note: "TypeSafe AI Jev inbound triage key" },
  { name: "EMAIL_WEBHOOK_SECRET", required: false, scope: "ops", note: "HMAC/Bearer secret for POST /api/webhooks/email-events" },
  { name: "OPS_ALERT_WEBHOOK_URL", required: false, scope: "ops", note: "Out-of-band HTTPS webhook (Slack/Discord/PagerDuty)" },
];

export const LEAST_PRIVILEGE_PERMISSIONS = {
  account: [
    "Account Settings: Read",
    "D1: Edit",
    "Workers Scripts: Edit",
    "Workers R2 Storage: Edit",
    "Queues: Edit",
    "Vectorize: Edit (optional, semantic search)",
    "Workers KV Storage: Edit (only if kv_namespaces declared)",
    "Email Sending: Edit (for outbound sending + event subscriptions)",
  ],
  zone: [
    "Zone: Read",
    "DNS: Edit",
    "Email Routing Rules: Edit",
    "Email Routing Addresses: Read",
    "Workers Routes: Edit (for custom domains and portal host)",
  ],
};

/** Parse JSONC safely: strips `//` and `/* * /` comments outside strings and trailing commas. */
export function parseJsonc(text) {
  let out = "";
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    out += ch;
  }

  const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(withoutTrailingCommas);
}

export function parseCliArgs(argv) {
  const opts = {
    mode: "plan",
    config: DEFAULT_CONFIG,
    accountId: "",
    workerName: "",
    zones: [],
    offlinePlan: false,
    confirmProduction: false,
    applyMigrations: false,
    deployWorker: false,
    allowTakeover: false,
    includeBackupBucket: true,
    backupBucketName: "mail-vault-backups",
    saasOrigin: "https://mail.tung.codes",
    json: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--") continue;
    else if (arg.startsWith("--mode=")) opts.mode = arg.slice(7).toLowerCase();
    else if (arg === "--plan" || arg === "--dry-run") opts.mode = "plan";
    else if (arg === "--apply") opts.mode = "apply";
    else if (arg === "--health") opts.mode = "health";
    else if (arg.startsWith("--config=")) opts.config = resolve(arg.slice(9));
    else if (arg.startsWith("--account-id=")) opts.accountId = arg.slice(13).trim();
    else if (arg.startsWith("--worker-name=")) opts.workerName = arg.slice(14).trim();
    else if (arg.startsWith("--zones=")) {
      opts.zones = arg.slice(8).split(",").map((z) => z.trim().toLowerCase()).filter(Boolean);
    } else if (arg === "--offline-plan") opts.offlinePlan = true;
    else if (arg === "--confirm-production") opts.confirmProduction = true;
    else if (arg === "--apply-migrations") opts.applyMigrations = true;
    else if (arg === "--deploy-worker") opts.deployWorker = true;
    else if (arg === "--allow-takeover") opts.allowTakeover = true;
    else if (arg === "--no-backup-bucket") opts.includeBackupBucket = false;
    else if (arg.startsWith("--backup-bucket=")) opts.backupBucketName = arg.slice(16).trim();
    else if (arg.startsWith("--saas-origin=")) opts.saasOrigin = arg.slice(14).trim().replace(/\/+$/, "");
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!["plan", "apply", "health"].includes(opts.mode)) {
    throw new Error(`Invalid --mode=${opts.mode}. Expected plan, apply, or health.`);
  }
  return opts;
}

function apexFromHost(host) {
  const parts = String(host).trim().toLowerCase().replace(/\.+$/, "").split(".");
  if (parts.length <= 2) return parts.join(".");
  return parts.slice(-2).join(".");
}

function unquoteTxt(content) {
  const t = String(content ?? "").trim();
  if (t.startsWith('"') && t.endsWith('"')) return t.slice(1, -1).replace(/"\s+"/g, "").trim();
  return t;
}

export function extractDesiredState(config, opts = {}) {
  const configDir = opts.configDir ?? dirname(opts.config ?? DEFAULT_CONFIG);
  const vars = config.vars && typeof config.vars === "object" ? config.vars : {};
  const workerName = opts.workerName || config.name || "mail-vault";
  const environment = String(vars.ENVIRONMENT || "production").toLowerCase();
  const accountId = opts.accountId || process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID || vars.CF_ACCOUNT_ID || "";

  const d1Databases = (config.d1_databases ?? []).map((d) => {
    const migDir = resolve(configDir, d.migrations_dir || "migrations");
    const migrations = existsSync(migDir)
      ? readdirSync(migDir).filter((f) => /^\d[\w.-]*\.sql$/.test(f)).sort()
      : [];
    return {
      binding: d.binding,
      name: d.database_name,
      id: d.database_id || null,
      migrationsDir: d.migrations_dir || "migrations",
      migrations,
    };
  });

  const r2Set = new Map();
  for (const b of config.r2_buckets ?? []) {
    r2Set.set(b.bucket_name, { binding: b.binding, name: b.bucket_name, purpose: "worker-binding" });
  }
  if (opts.includeBackupBucket !== false) {
    const backupName = opts.backupBucketName || "mail-vault-backups";
    if (!r2Set.has(backupName)) {
      r2Set.set(backupName, { binding: null, name: backupName, purpose: "offline-d1-backup" });
    }
  }

  const kvNamespaces = (config.kv_namespaces ?? []).map((kv) => ({
    binding: kv.binding,
    id: kv.id || null,
    title: kv.title || `${workerName}-${kv.binding.toLowerCase()}`,
  }));

  // Order DLQs BEFORE their parent queues so consumer binding creation always succeeds on first run.
  const dlqNames = new Set();
  const primaryQueues = new Set();
  for (const p of config.queues?.producers ?? []) primaryQueues.add(p.queue);
  for (const c of config.queues?.consumers ?? []) {
    primaryQueues.add(c.queue);
    if (c.dead_letter_queue) dlqNames.add(c.dead_letter_queue);
  }
  const queues = [
    ...[...dlqNames].sort().map((name) => ({ name, role: "dlq" })),
    ...[...primaryQueues].filter((q) => !dlqNames.has(q)).sort().map((name) => ({ name, role: "primary" })),
  ];

  const vectorizeIndexes = (config.vectorize ?? []).map((v) => ({
    binding: v.binding,
    name: v.index_name,
  }));

  const durableObjects = (config.durable_objects?.bindings ?? []).map((d) => ({
    binding: d.name,
    className: d.class_name,
  }));

  const customDomains = (config.routes ?? [])
    .filter((r) => r.custom_domain === true && r.pattern)
    .map((r) => ({ hostname: String(r.pattern).toLowerCase(), zone: apexFromHost(r.pattern) }));

  let portalHost = null;
  if (vars.PORTAL_ORIGIN) {
    try {
      portalHost = new URL(vars.PORTAL_ORIGIN).hostname.toLowerCase();
    } catch {
      portalHost = null;
    }
  }

  const derivedZones = new Set(customDomains.map((d) => d.zone));
  const zones = opts.zones && opts.zones.length > 0 ? opts.zones : [...derivedZones].sort();

  const sendingSubdomains = [];
  if (vars.AUTH_EMAIL_FROM && String(vars.AUTH_EMAIL_FROM).includes("@")) {
    const host = String(vars.AUTH_EMAIL_FROM).split("@")[1].trim().toLowerCase();
    if (host) sendingSubdomains.push(host);
  }

  return {
    workerName,
    environment,
    accountId,
    compatibilityDate: config.compatibility_date || null,
    crons: config.triggers?.crons ?? [],
    d1Databases,
    r2Buckets: [...r2Set.values()],
    kvNamespaces,
    queues,
    deliveryEventsQueue: vars.DELIVERY_EVENTS_QUEUE || "mail-delivery-events",
    vectorizeIndexes,
    durableObjects,
    doMigrations: (config.migrations ?? []).map((m) => m.tag),
    analyticsDatasets: (config.analytics_engine_datasets ?? []).map((a) => a.dataset),
    sendEmailBindings: (config.send_email ?? []).map((s) => s.name),
    customDomains,
    portalHost,
    zones,
    sendingSubdomains,
    varKeys: Object.keys(vars).sort(),
    secrets: SECRET_CATALOG,
  };
}

/**
 * Pure diff planner. Pass `actual = null` for an offline blueprint plan.
 * Never performs I/O; safe for deterministic unit testing and dry-run previews.
 */
export function planInfraChanges(desired, actual, opts = {}) {
  const allowTakeover = Boolean(opts.allowTakeover);
  const offline = actual === null;
  const actions = [];
  let order = 0;
  const add = (kind, name, op, reason, detail = undefined) => {
    order += 1;
    actions.push({ order, kind, name, op, reason, ...(detail !== undefined ? { detail } : {}) });
  };

  // 1. D1 databases & migrations
  const liveD1ByName = new Map((actual?.d1Databases ?? []).map((d) => [d.name, d]));
  for (const d1 of desired.d1Databases) {
    if (offline) {
      add("d1_database", d1.name, "create", `Ensure D1 database (binding ${d1.binding})`, { id: d1.id });
      add("d1_migrations", d1.name, "manual", `Verify/apply up to ${d1.migrations.length} SQL migration(s)`);
      continue;
    }
    const existing = liveD1ByName.get(d1.name);
    if (!existing) {
      add("d1_database", d1.name, "create", `D1 database missing (binding ${d1.binding})`);
    } else if (d1.id && existing.uuid && existing.uuid !== d1.id) {
      add("d1_database", d1.name, "blocked", `D1 UUID mismatch: wrangler=${d1.id}, live=${existing.uuid}`);
    } else {
      add("d1_database", d1.name, "unchanged", `Exists (${existing.uuid || d1.id || "ok"})`);
    }
    if (Array.isArray(actual?.appliedMigrationsByDb?.[d1.name])) {
      const applied = new Set(actual.appliedMigrationsByDb[d1.name]);
      const pending = d1.migrations.filter((m) => !applied.has(m));
      if (pending.length > 0) {
        add("d1_migrations", d1.name, "update", `${pending.length} pending migration(s)`, { pending });
      } else {
        add("d1_migrations", d1.name, "unchanged", `All ${d1.migrations.length} migrations applied`);
      }
    } else {
      add("d1_migrations", d1.name, "manual", `Check pending migrations (${d1.migrations.length} local files)`);
    }
  }

  // 2. R2 buckets
  const liveR2 = new Set((actual?.r2Buckets ?? []).map((b) => b.name));
  for (const bucket of desired.r2Buckets) {
    if (offline) {
      add("r2_bucket", bucket.name, "create", `Ensure R2 bucket (${bucket.purpose})`);
    } else if (!liveR2.has(bucket.name)) {
      add("r2_bucket", bucket.name, "create", `R2 bucket missing (${bucket.purpose})`);
    } else {
      add("r2_bucket", bucket.name, "unchanged", `Exists (${bucket.purpose})`);
    }
  }

  // 3. KV namespaces
  const liveKv = new Set((actual?.kvNamespaces ?? []).map((k) => k.id || k.title));
  if (desired.kvNamespaces.length === 0) {
    add("kv_namespace", "(none)", "unchanged", "No KV namespaces declared in wrangler.jsonc");
  } else {
    for (const kv of desired.kvNamespaces) {
      const present = !offline && ((kv.id && liveKv.has(kv.id)) || liveKv.has(kv.title));
      add("kv_namespace", kv.title, present ? "unchanged" : "create", present ? "Exists" : `Create KV (binding ${kv.binding})`);
    }
  }

  // 4. Queues (DLQs before primary)
  const liveQueues = new Set((actual?.queues ?? []).map((q) => q.queue_name || q.name));
  for (const q of desired.queues) {
    if (offline) {
      add("queue", q.name, "create", `Ensure ${q.role.toUpperCase()} queue`);
    } else if (!liveQueues.has(q.name)) {
      add("queue", q.name, "create", `${q.role.toUpperCase()} queue missing`);
    } else {
      add("queue", q.name, "unchanged", `Exists (${q.role})`);
    }
  }

  // 5. Vectorize indexes
  const liveVec = new Set((actual?.vectorizeIndexes ?? []).map((v) => v.name));
  for (const vec of desired.vectorizeIndexes) {
    const present = !offline && liveVec.has(vec.name);
    add(
      "vectorize_index",
      vec.name,
      present ? "unchanged" : "create",
      present ? "Exists" : `Create Vectorize index (binding ${vec.binding}, 1024-dim cosine)`,
    );
  }

  // 6. Durable Objects + Analytics Engine + Worker bundle
  for (const dob of desired.durableObjects) {
    add(
      "durable_object",
      dob.className,
      "unchanged",
      `Managed declaratively via Worker deploy (binding ${dob.binding}, migrations: ${desired.doMigrations.join(",") || "none"})`,
    );
  }
  for (const ds of desired.analyticsDatasets) {
    add("analytics_dataset", ds, "unchanged", "Auto-created by Cloudflare on first Worker deploy/write");
  }
  const workerExists = !offline && Boolean(actual?.workerExists);
  if (opts.deployWorker) {
    add("worker_script", desired.workerName, workerExists ? "update" : "create", "Deploy via `wrangler deploy --keep-vars`");
  } else if (offline) {
    add("worker_script", desired.workerName, "manual", "Run `pnpm run deploy` (or pass `--deploy-worker` to apply)");
  } else {
    add(
      "worker_script",
      desired.workerName,
      workerExists ? "unchanged" : "create",
      workerExists
        ? "Worker exists (pass `--deploy-worker` to publish a new build)"
        : "Worker script not yet deployed",
    );
  }

  // 7. Custom Domains & Portal route
  const liveDomains = new Set((actual?.customDomains ?? []).map((d) => String(d.hostname).toLowerCase()));
  const liveZonesByName = new Map((actual?.zones ?? []).map((z) => [String(z.name).toLowerCase(), z]));
  for (const cd of desired.customDomains) {
    if (offline) {
      add("custom_domain", cd.hostname, "create", `Attach custom domain to Worker ${desired.workerName} (zone ${cd.zone})`);
    } else if (liveDomains.has(cd.hostname)) {
      add("custom_domain", cd.hostname, "unchanged", `Attached to ${desired.workerName}`);
    } else {
      const zone = liveZonesByName.get(cd.zone);
      if (!zone) {
        add("custom_domain", cd.hostname, "blocked", `Zone ${cd.zone} not visible to current API token`);
      } else {
        add("custom_domain", cd.hostname, "create", `Attach custom domain (zone_id=${zone.id})`, { zoneId: zone.id });
      }
    }
  }
  if (desired.portalHost) {
    add(
      "portal_route",
      desired.portalHost,
      "manual",
      `External customer portal host; attach with scripts/ops/portal-route.sh <zone-id> ${desired.portalHost}`,
    );
  }

  // 8. Per-zone Email Routing, Catch-all & Mail DNS (MX, SPF, DKIM, DMARC)
  for (const zoneName of desired.zones) {
    if (offline) {
      add("email_routing", zoneName, "create", "Enable Cloudflare Email Routing on zone");
      add("email_catch_all", zoneName, "update", `Route catch-all to Worker ${desired.workerName}`);
      add("dns_spf", zoneName, "create", "Ensure single SPF record includes _spf.mx.cloudflare.net");
      add("dns_dmarc", `_dmarc.${zoneName}`, "create", "Ensure DMARC TXT record (v=DMARC1; p=quarantine; ...)");
      add("dns_dkim", zoneName, "manual", "Verify Email Sending DKIM CNAME/TXT under *._domainkey");
      add(
        "queue_subscription",
        `${zoneName} -> ${desired.deliveryEventsQueue}`,
        "manual",
        "Attach Email Sending event subscription via scripts/ops/queues-subscription.sh <zone-id>",
      );
      continue;
    }
    const zone = liveZonesByName.get(zoneName);
    if (!zone) {
      add("email_routing", zoneName, "blocked", `Zone ${zoneName} not found or inaccessible`);
      continue;
    }
    const zState = actual?.zoneDetails?.[zone.id] ?? {};
    const dns = (zState.dnsRecords ?? []).map((r) => ({
      ...r,
      type: String(r.type).toUpperCase(),
      name: String(r.name).toLowerCase().replace(/\.+$/, ""),
      content: String(r.type).toUpperCase() === "TXT" ? unquoteTxt(r.content) : String(r.content).toLowerCase().replace(/\.+$/, ""),
    }));

    const mx = dns.filter((r) => r.type === "MX" && r.name === zoneName);
    const foreignMx = mx.filter((r) => !CLOUDFLARE_MX_HOSTS.has(r.content));
    const cfMx = mx.filter((r) => CLOUDFLARE_MX_HOSTS.has(r.content));
    if (foreignMx.length > 0 && !allowTakeover) {
      add(
        "email_routing",
        zoneName,
        "blocked",
        `Foreign MX conflict (${foreignMx.map((r) => r.content).join(", ")}); pass --allow-takeover to replace`,
        { zoneId: zone.id, foreignMx: foreignMx.map((r) => r.content) },
      );
    } else if (zState.routingEnabled && cfMx.length === 3 && foreignMx.length === 0) {
      add("email_routing", zoneName, "unchanged", "Email Routing enabled with 3 Cloudflare MX records");
    } else {
      add(
        "email_routing",
        zoneName,
        "update",
        foreignMx.length > 0 ? "Enable Email Routing (takeover approved)" : "Enable Email Routing on zone",
        { zoneId: zone.id },
      );
    }

    const catchAll = zState.catchAll;
    const pointsToUs =
      catchAll?.enabled &&
      Array.isArray(catchAll.actions) &&
      catchAll.actions.some((a) => a.type === "worker" && Array.isArray(a.value) && a.value.includes(desired.workerName));
    const hasForeignCatchAll = Boolean(catchAll?.enabled && !pointsToUs);
    if (pointsToUs) {
      add("email_catch_all", zoneName, "unchanged", `Catch-all routes to Worker ${desired.workerName}`);
    } else if (hasForeignCatchAll && !allowTakeover) {
      add(
        "email_catch_all",
        zoneName,
        "blocked",
        "Existing catch-all routes elsewhere; pass --allow-takeover to replace",
        { zoneId: zone.id },
      );
    } else {
      add("email_catch_all", zoneName, "update", `Point catch-all rule to Worker ${desired.workerName}`, { zoneId: zone.id });
    }

    // SPF
    const spf = dns.filter((r) => r.type === "TXT" && r.name === zoneName && /^v=spf1(?:\s|$)/i.test(r.content));
    if (spf.length > 1) {
      add("dns_spf", zoneName, "blocked", `Multiple (${spf.length}) SPF records found; merge manually via /api/domains/:id/spf-merge`, { zoneId: zone.id });
    } else if (spf.length === 0) {
      add("dns_spf", zoneName, "create", "Publish `v=spf1 include:_spf.mx.cloudflare.net ~all`", { zoneId: zone.id });
    } else if (/include:_spf\.mx\.cloudflare\.net/i.test(spf[0].content)) {
      add("dns_spf", zoneName, "unchanged", `SPF present (${spf[0].content.slice(0, 72)})`);
    } else {
      add("dns_spf", zoneName, "update", "Merge `include:_spf.mx.cloudflare.net` into existing SPF record", {
        zoneId: zone.id,
        recordId: spf[0].id,
        existing: spf[0].content,
      });
    }

    // DMARC
    const dmarc = dns.filter((r) => r.type === "TXT" && r.name === `_dmarc.${zoneName}` && /^v=DMARC1\b/i.test(r.content));
    if (dmarc.length > 1) {
      add("dns_dmarc", `_dmarc.${zoneName}`, "blocked", `Multiple (${dmarc.length}) DMARC records exist`, { zoneId: zone.id });
    } else if (dmarc.length === 0) {
      add(
        "dns_dmarc",
        `_dmarc.${zoneName}`,
        "create",
        `Publish baseline DMARC (v=DMARC1; p=quarantine; rua=mailto:dmarc@${zoneName}; adkim=r; aspf=r; pct=100)`,
        { zoneId: zone.id },
      );
    } else {
      add("dns_dmarc", `_dmarc.${zoneName}`, "unchanged", `DMARC present (${dmarc[0].content.slice(0, 72)})`);
    }

    // DKIM (read-only audit — published by Cloudflare Email Sending onboarding)
    const dkim = dns.filter(
      (r) =>
        (r.type === "CNAME" || r.type === "TXT") &&
        (r.name.endsWith(`._domainkey.${zoneName}`) || r.name.endsWith(`._domainkey.send.${zoneName}`)),
    );
    if (dkim.length > 0) {
      add("dns_dkim", zoneName, "unchanged", `${dkim.length} DKIM record(s) found`);
    } else {
      add(
        "dns_dkim",
        zoneName,
        "manual",
        `No DKIM records found; enable Cloudflare Email Sending for ${zoneName} or send.${zoneName}`,
      );
    }

    // Delivery event queue subscription
    add(
      "queue_subscription",
      `${zoneName} -> ${desired.deliveryEventsQueue}`,
      "manual",
      `Run: CF_API_TOKEN=... CF_ACCOUNT_ID=${desired.accountId || "<account>"} ./scripts/ops/queues-subscription.sh ${zone.id}`,
    );
  }

  // 9. Required & optional Worker secrets (names only, never values!)
  const liveSecrets = new Set(actual?.secretNames ?? []);
  for (const sec of desired.secrets) {
    if (offline) {
      add(
        "worker_secret",
        sec.name,
        "manual",
        `${sec.required ? "REQUIRED" : "optional"} (${sec.scope}): set via \`npx wrangler secret put ${sec.name}\``,
      );
    } else if (liveSecrets.has(sec.name)) {
      add("worker_secret", sec.name, "unchanged", `Present on Worker (${sec.scope})`);
    } else if (sec.required) {
      add(
        "worker_secret",
        sec.name,
        "manual",
        `MISSING REQUIRED (${sec.scope}): run \`npx wrangler secret put ${sec.name}\` (${sec.note})`,
      );
    } else {
      add("worker_secret", sec.name, "unchanged", `Optional secret unset (${sec.scope}: ${sec.note})`);
    }
  }

  const summary = { create: 0, update: 0, unchanged: 0, blocked: 0, manual: 0, total: actions.length };
  for (const a of actions) summary[a.op] = (summary[a.op] ?? 0) + 1;

  return {
    mode: opts.mode || "plan",
    offline,
    workerName: desired.workerName,
    environment: desired.environment,
    accountId: desired.accountId ? `${desired.accountId.slice(0, 6)}...${desired.accountId.slice(-4)}` : "(unset)",
    summary,
    actions,
  };
}

function createCfClient({ token, readOnly, fetchImpl = fetch }) {
  return async function cf(method, path, body) {
    const upper = String(method).toUpperCase();
    if (readOnly && upper !== "GET") {
      throw new Error(`MUTATION_BLOCKED_IN_PLAN_MODE: refused ${upper} ${path}`);
    }
    const res = await fetchImpl(`${CF_API}${path}`, {
      method: upper,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      const code = json?.errors?.[0]?.code ?? res.status;
      const msg = json?.errors?.[0]?.message ?? `HTTP ${res.status}`;
      const err = new Error(`Cloudflare API ${upper} ${path} failed (${code}): ${msg}`);
      err.status = res.status;
      throw err;
    }
    return json.result;
  };
}

export async function inspectLiveState({ desired, accountId, token, fetchImpl = fetch }) {
  const cf = createCfClient({ token, readOnly: true, fetchImpl });
  const acc = encodeURIComponent(accountId);
  const safeList = async (path) => {
    try {
      const r = await cf("GET", path);
      if (Array.isArray(r)) return r;
      if (r && Array.isArray(r.buckets)) return r.buckets;
      if (r && Array.isArray(r.result)) return r.result;
      return [];
    } catch {
      return [];
    }
  };

  const [d1Databases, r2Buckets, kvNamespaces, queues, vectorizeIndexes, customDomains, zones] =
    await Promise.all([
      safeList(`/accounts/${acc}/d1/database?per_page=100`),
      safeList(`/accounts/${acc}/r2/buckets`),
      desired.kvNamespaces.length > 0 ? safeList(`/accounts/${acc}/storage/kv/namespaces?per_page=100`) : Promise.resolve([]),
      safeList(`/accounts/${acc}/queues`),
      desired.vectorizeIndexes.length > 0 ? safeList(`/accounts/${acc}/vectorize/v2/indexes`) : Promise.resolve([]),
      safeList(`/accounts/${acc}/workers/domains`),
      safeList(`/zones?account.id=${acc}&per_page=100`),
    ]);

  let workerExists = false;
  let secretNames = [];
  try {
    const scripts = await safeList(`/accounts/${acc}/workers/scripts`);
    workerExists = scripts.some((s) => s.id === desired.workerName);
    if (workerExists) {
      const secrets = await safeList(`/accounts/${acc}/workers/scripts/${encodeURIComponent(desired.workerName)}/secrets`);
      secretNames = secrets.map((s) => s.name).filter(Boolean);
    }
  } catch {
    workerExists = false;
  }

  const zoneDetails = {};
  const zoneByName = new Map(zones.map((z) => [String(z.name).toLowerCase(), z]));
  for (const zoneName of desired.zones) {
    const z = zoneByName.get(zoneName);
    if (!z) continue;
    const zid = encodeURIComponent(z.id);
    const [dnsRecords, routing, catchAll] = await Promise.all([
      safeList(`/zones/${zid}/dns_records?per_page=200`),
      cf("GET", `/zones/${zid}/email/routing`).catch(() => ({ enabled: false })),
      cf("GET", `/zones/${zid}/email/routing/rules/catch_all`).catch(() => null),
    ]);
    zoneDetails[z.id] = {
      dnsRecords,
      routingEnabled: Boolean(routing?.enabled),
      catchAll,
    };
  }

  return {
    d1Databases,
    r2Buckets,
    kvNamespaces,
    queues,
    vectorizeIndexes,
    customDomains,
    zones,
    zoneDetails,
    workerExists,
    secretNames,
  };
}

export async function runHealthChecks({ saasOrigin = "https://mail.tung.codes", fetchImpl = fetch } = {}) {
  const checks = [
    {
      name: "Public health (D1 + R2)",
      url: `${saasOrigin}/api/health`,
      expectStatus: [200],
      assertJson: (j) => j?.ok === true && j?.checks?.d1 === "ok" && j?.checks?.r2 === "ok",
    },
    {
      name: "SaaS session flags",
      url: `${saasOrigin}/api/saas/session`,
      expectStatus: [200],
      assertJson: (j) => j && typeof j.saasRegistrationOpen === "boolean",
    },
    {
      name: "Commercial billing plans",
      url: `${saasOrigin}/api/billing/plans`,
      expectStatus: [200],
      assertJson: (j) => Array.isArray(j?.plans) && j.plans.length >= 1,
    },
    {
      name: "Privacy policy",
      url: `${saasOrigin}/privacy`,
      expectStatus: [200],
    },
    {
      name: "Terms of service",
      url: `${saasOrigin}/terms`,
      expectStatus: [200],
    },
  ];
  const results = [];
  for (const c of checks) {
    const t0 = Date.now();
    try {
      const res = await fetchImpl(c.url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
      const latencyMs = Date.now() - t0;
      let ok = c.expectStatus.includes(res.status);
      let detail = `HTTP ${res.status}`;
      if (ok && c.assertJson) {
        const body = await res.json().catch(() => null);
        ok = Boolean(c.assertJson(body));
        detail += ok ? " (verified)" : " (unexpected JSON)";
      }
      results.push({ name: c.name, url: c.url, ok, status: res.status, latencyMs, detail });
    } catch (err) {
      results.push({
        name: c.name,
        url: c.url,
        ok: false,
        status: 0,
        latencyMs: Date.now() - t0,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { ok: results.every((r) => r.ok), results };
}

function defaultRunWrangler(args, workerDir, env) {
  const [cmd, cmdArgs] = process.env.CI
    ? ["npx", ["--yes", `wrangler@${WRANGLER_VERSION}`, ...args]]
    : ["pnpm", ["exec", "wrangler", ...args]];
  const res = spawnSync(cmd, cmdArgs, { cwd: workerDir, env: { ...process.env, ...env }, stdio: "inherit" });
  if (res.status !== 0) throw new Error(`wrangler ${args.join(" ")} exited with ${res.status}`);
}

export async function executeInfra({
  desired,
  mode = "plan",
  offlinePlan = false,
  confirmProduction = false,
  applyMigrations = false,
  deployWorker = false,
  allowTakeover = false,
  accountId = desired.accountId,
  token = "",
  saasOrigin = "https://mail.tung.codes",
  workerDir = join(REPO_ROOT, "apps/worker"),
  configPath = DEFAULT_CONFIG,
  fetchImpl = fetch,
  runWrangler = defaultRunWrangler,
}) {
  if (mode === "health") {
    return runHealthChecks({ saasOrigin, fetchImpl });
  }

  if (mode === "plan" && offlinePlan) {
    return planInfraChanges(desired, null, { mode: "plan", deployWorker, allowTakeover });
  }

  if (!token || !accountId) {
    throw new Error(
      "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required for live plan/apply (or pass --offline-plan).",
    );
  }

  const actual = await inspectLiveState({ desired, accountId, token, fetchImpl });
  const plan = planInfraChanges(desired, actual, { mode, deployWorker, allowTakeover });

  if (mode === "plan") {
    return plan;
  }

  if (desired.environment === "production" && !confirmProduction) {
    throw new Error("Apply to production requires explicit --confirm-production flag.");
  }
  if (plan.summary.blocked > 0) {
    const names = plan.actions.filter((a) => a.op === "blocked").map((a) => `${a.kind}:${a.name}`).join(", ");
    throw new Error(`Refusing to apply while ${plan.summary.blocked} action(s) are blocked: ${names}`);
  }

  const cf = createCfClient({ token, readOnly: false, fetchImpl });
  const acc = encodeURIComponent(accountId);
  const applied = [];

  for (const action of plan.actions) {
    if (action.op !== "create" && action.op !== "update") continue;
    if (action.kind === "d1_database" && action.op === "create") {
      await cf("POST", `/accounts/${acc}/d1/database`, { name: action.name });
      applied.push(action);
    } else if (action.kind === "r2_bucket" && action.op === "create") {
      await cf("POST", `/accounts/${acc}/r2/buckets`, { name: action.name });
      applied.push(action);
    } else if (action.kind === "kv_namespace" && action.op === "create") {
      await cf("POST", `/accounts/${acc}/storage/kv/namespaces`, { title: action.name });
      applied.push(action);
    } else if (action.kind === "queue" && action.op === "create") {
      await cf("POST", `/accounts/${acc}/queues`, { queue_name: action.name });
      applied.push(action);
    } else if (action.kind === "vectorize_index" && action.op === "create") {
      await cf("POST", `/accounts/${acc}/vectorize/v2/indexes`, {
        name: action.name,
        config: { dimensions: 1024, metric: "cosine" },
      });
      applied.push(action);
    } else if (action.kind === "custom_domain" && action.detail?.zoneId) {
      await cf("PUT", `/accounts/${acc}/workers/domains`, {
        hostname: action.name,
        service: desired.workerName,
        environment: "production",
        zone_id: action.detail.zoneId,
      });
      applied.push(action);
    } else if (action.kind === "email_routing" && action.detail?.zoneId) {
      await cf("POST", `/zones/${encodeURIComponent(action.detail.zoneId)}/email/routing/enable`, {});
      applied.push(action);
    } else if (action.kind === "email_catch_all" && action.detail?.zoneId) {
      await cf("PUT", `/zones/${encodeURIComponent(action.detail.zoneId)}/email/routing/rules/catch_all`, {
        enabled: true,
        name: "MailVault catch-all",
        matchers: [{ type: "all" }],
        actions: [{ type: "worker", value: [desired.workerName] }],
      });
      applied.push(action);
    } else if (action.kind === "dns_spf" && action.detail?.zoneId) {
      const zid = encodeURIComponent(action.detail.zoneId);
      if (action.op === "create") {
        await cf("POST", `/zones/${zid}/dns_records`, {
          type: "TXT",
          name: action.name,
          content: '"v=spf1 include:_spf.mx.cloudflare.net ~all"',
          ttl: 1,
        });
      } else if (action.detail.recordId && action.detail.existing) {
        const merged = action.detail.existing.replace(/\s+([+\-~?]all)\s*$/i, " include:_spf.mx.cloudflare.net $1");
        await cf("PATCH", `/zones/${zid}/dns_records/${encodeURIComponent(action.detail.recordId)}`, {
          content: `"${merged}"`,
        });
      }
      applied.push(action);
    } else if (action.kind === "dns_dmarc" && action.detail?.zoneId && action.op === "create") {
      const zone = action.name.replace(/^_dmarc\./, "");
      await cf("POST", `/zones/${encodeURIComponent(action.detail.zoneId)}/dns_records`, {
        type: "TXT",
        name: action.name,
        content: `"v=DMARC1; p=quarantine; rua=mailto:dmarc@${zone}; adkim=r; aspf=r; pct=100"`,
        ttl: 1,
      });
      applied.push(action);
    }
  }

  const wranglerEnv = { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId };
  if (applyMigrations) {
    for (const d1 of desired.d1Databases) {
      runWrangler(["d1", "migrations", "apply", d1.name, "--remote", "--config", configPath], workerDir, wranglerEnv);
    }
  }
  if (deployWorker) {
    runWrangler(["deploy", "--config", configPath, "--keep-vars"], workerDir, wranglerEnv);
  }

  return { ...plan, appliedCount: applied.length, applied };
}

function printPlan(plan) {
  console.log(
    `MailVault Cloudflare IaC [${plan.mode.toUpperCase()}${plan.offline ? " / OFFLINE" : ""}] worker=${plan.workerName} env=${plan.environment} account=${plan.accountId}`,
  );
  console.log("");
  for (const a of plan.actions) {
    const tag = a.op.toUpperCase().padEnd(9);
    console.log(`  ${String(a.order).padStart(2, "0")}. [${tag}] ${a.kind.padEnd(19)} ${a.name} -- ${a.reason}`);
  }
  console.log("");
  const s = plan.summary;
  console.log(
    `Summary: total=${s.total} create=${s.create} update=${s.update} unchanged=${s.unchanged} blocked=${s.blocked} manual=${s.manual}`,
  );
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(
        [
          "Usage: node scripts/ops/cf-infra.mjs [options]",
          "  --mode=plan|apply|health   Operation mode (default: plan, read-only)",
          "  --offline-plan             Build desired blueprint without calling Cloudflare API",
          "  --config=<wrangler.jsonc>  Path to wrangler config (default: apps/worker/wrangler.jsonc)",
          "  --account-id=<id>          Override Cloudflare account ID",
          "  --worker-name=<name>       Override Worker name",
          "  --zones=a.com,b.com        Override target mail zones",
          "  --allow-takeover           Allow replacing conflicting foreign MX / catch-all rules",
          "  --confirm-production       Required guard when running --mode=apply on production",
          "  --apply-migrations         Run `wrangler d1 migrations apply --remote` during apply",
          "  --deploy-worker            Run `wrangler deploy --keep-vars` during apply",
          "  --saas-origin=<url>        Origin probed by --mode=health",
          "  --json                     Emit machine-readable JSON output",
        ].join("\n"),
      );
      process.exit(0);
    }

    const raw = readFileSync(opts.config, "utf-8");
    const parsed = parseJsonc(raw);
    const desired = extractDesiredState(parsed, opts);
    const token = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || "";

    const result = await executeInfra({
      desired,
      mode: opts.mode,
      offlinePlan: opts.offlinePlan,
      confirmProduction: opts.confirmProduction,
      applyMigrations: opts.applyMigrations,
      deployWorker: opts.deployWorker,
      allowTakeover: opts.allowTakeover,
      accountId: desired.accountId,
      token,
      saasOrigin: opts.saasOrigin,
      configPath: opts.config,
    });

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (opts.mode === "health") {
      for (const r of result.results) {
        console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name} -> ${r.detail} (${r.latencyMs}ms)`);
      }
      process.exit(result.ok ? 0 : 1);
    } else {
      printPlan(result);
    }
    if (result.summary?.blocked > 0 && opts.mode === "apply") process.exit(1);
  } catch (err) {
    console.error(`ERROR ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
