import { MailStatus } from "@mailvault/shared/constants";
import { t } from "../../lib/i18n";

const STATUS_PILL: Record<string, { cls: string; key: string }> = {
  [MailStatus.Ready]: { cls: "ready", key: "status.ready" },
  [MailStatus.Conflict]: { cls: "conflict", key: "status.conflict" },
  [MailStatus.Failed]: { cls: "error", key: "status.error" },
  [MailStatus.Provisioning]: { cls: "accent", key: "status.provisioning" },
  [MailStatus.Verifying]: { cls: "accent", key: "status.verifying" },
  [MailStatus.Preflight]: { cls: "accent", key: "status.preflight" },
  [MailStatus.Disabled]: { cls: "neutral", key: "status.disabled" },
  [MailStatus.Discovered]: { cls: "neutral", key: "status.discovered" },
};

export type StatusPillTone = "ok" | "warn" | "danger" | "accent" | "ai" | "info" | "neutral";

export function StatusPill({
  status,
  tone,
  label,
}: {
  status: string;
  tone?: StatusPillTone;
  label?: string;
}) {
  const s = STATUS_PILL[status];
  const cls =
    tone === "ai"
      ? "ai"
      : tone === "info"
        ? "info"
        : tone === "ok"
          ? "ok"
          : tone === "warn"
            ? "warn"
            : tone === "danger"
              ? "danger"
              : tone === "accent"
                ? "accent"
                : tone === "neutral"
                  ? "neutral"
                  : (s?.cls ?? "neutral");
  return (
    <span className={`pill ${cls}`}>
      <span className="pill-dot" aria-hidden="true" />
      {label ?? (s ? t(s.key) : status)}
    </span>
  );
}

