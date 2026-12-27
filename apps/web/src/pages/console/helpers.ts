

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export function isAllowedCheckoutUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return host === "dodopayments.com" || host.endsWith(".dodopayments.com");
  } catch {
    return false;
  }
}

export function deliverabilityScoreClass(score: number): "is-ok" | "is-warn" | "is-danger" {
  if (score >= 85) return "is-ok";
  if (score >= 60) return "is-warn";
  return "is-danger";
}

export function checkTone(status: "pass" | "warn" | "fail" | "info"): string {
  if (status === "pass") return "ready";
  if (status === "fail") return "error";
  if (status === "warn") return "conflict";
  return "neutral";
}

export function authPillTone(result: string | null | undefined): string {
  const val = (result ?? "").trim().toLowerCase();
  if (val === "pass") return "ready";
  if (val === "fail" || val === "softfail" || val === "permerror") return "error";
  if (val === "temperror" || val === "neutral") return "conflict";
  return "neutral";
}

export function guardrailTone(status: "ok" | "warn" | "critical"): "ok" | "warn" | "danger" {
  if (status === "critical") return "danger";
  if (status === "warn") return "warn";
  return "ok";
}
