export interface InfraAction {
  order: number;
  kind: string;
  name: string;
  op: "create" | "update" | "unchanged" | "blocked" | "manual";
  reason: string;
  detail?: Record<string, unknown>;
}

export interface InfraPlan {
  mode: string;
  offline: boolean;
  workerName: string;
  environment: string;
  accountId: string;
  summary: {
    create: number;
    update: number;
    unchanged: number;
    blocked: number;
    manual: number;
    total: number;
  };
  actions: InfraAction[];
  appliedCount?: number;
  applied?: InfraAction[];
}

export interface DesiredState {
  workerName: string;
  environment: string;
  accountId: string;
  d1Databases: Array<{ binding: string; name: string; id: string | null; migrationsDir: string; migrations: string[] }>;
  r2Buckets: Array<{ binding: string | null; name: string; purpose: string }>;
  kvNamespaces: Array<{ binding: string; id: string | null; title: string }>;
  queues: Array<{ name: string; role: string }>;
  deliveryEventsQueue: string;
  vectorizeIndexes: Array<{ binding: string; name: string }>;
  durableObjects: Array<{ binding: string; className: string }>;
  customDomains: Array<{ hostname: string; zone: string }>;
  portalHost: string | null;
  zones: string[];
  varKeys: string[];
  secrets: Array<{ name: string; required: boolean; scope: string; note: string }>;
}

export interface HealthResult {
  ok: boolean;
  results: Array<{
    name: string;
    url: string;
    ok: boolean;
    status: number;
    latencyMs: number;
    detail: string;
  }>;
}

export const SECRET_CATALOG: Array<{ name: string; required: boolean; scope: string; note: string }>;
export const LEAST_PRIVILEGE_PERMISSIONS: { account: string[]; zone: string[] };

export function parseJsonc(text: string): Record<string, unknown>;
export function parseCliArgs(argv: string[]): Record<string, unknown>;
export function extractDesiredState(
  config: Record<string, unknown>,
  opts?: Record<string, unknown>,
): DesiredState;
export function planInfraChanges(
  desired: DesiredState,
  actual: Record<string, unknown> | null,
  opts?: Record<string, unknown>,
): InfraPlan;
export function executeInfra(opts: Record<string, unknown>): Promise<InfraPlan>;
export function runHealthChecks(opts?: { saasOrigin?: string; fetchImpl?: typeof fetch }): Promise<HealthResult>;
