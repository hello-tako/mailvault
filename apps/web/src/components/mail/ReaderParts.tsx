import type { MessageAuth } from "@mailvault/shared";
import { formatBytes } from "../../lib/format";
import { t } from "../../lib/i18n";
import { IconSparkles } from "../Icons";
import { Chip } from "../ui";

/**
 * SPF / DKIM / DMARC as three stickers. Only the *aligned* pass is trusted (the raw result
 * is attacker-reachable), so a chip goes mint only when `alignedPass` says so; an explicit
 * fail is coral; anything else is a plain chip with the raw word for the curious.
 */
export function AuthChips({ auth }: { auth: MessageAuth | null | undefined }) {
  if (!auth || !auth.observed) return null;
  const rows: Array<["spf" | "dkim" | "dmarc", string]> = [
    ["spf", "SPF"],
    ["dkim", "DKIM"],
    ["dmarc", "DMARC"],
  ];
  return (
    <div className="auth-chips" role="list" aria-label={t("reader.verifiedTitle")}>
      {rows.map(([key, name]) => {
        const raw = auth[key];
        const pass = auth.alignedPass[key];
        const fail = !pass && raw !== null && /fail|softfail|permerror/i.test(raw);
        return (
          <span role="listitem" key={key}>
            <Chip tone={pass ? "mint" : fail ? "coral" : "plain"} title={raw ?? undefined}>
              {pass ? "✓" : fail ? "✕" : "–"} {name}
            </Chip>
          </span>
        );
      })}
    </div>
  );
}

/** The violet AI card: AI output is always on violet, so it is never mistaken for the letter. */
export function AiCard({
  title,
  meta,
  children,
}: {
  title: React.ReactNode;
  meta?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="ai-card" aria-label={typeof title === "string" ? title : undefined}>
      <div className="ai-card-head">
        <IconSparkles size={17} />
        <b>{title}</b>
        {meta ? <span className="ai-card-meta">{meta}</span> : null}
      </div>
      <div className="ai-card-body">{children}</div>
    </section>
  );
}

const FILE_TONE_CLS: Record<string, string> = {
  pdf: "file-ic--coral",
  doc: "file-ic--sky",
  docx: "file-ic--sky",
  xls: "file-ic--mint",
  xlsx: "file-ic--mint",
  csv: "file-ic--mint",
  png: "file-ic--pink",
  jpg: "file-ic--pink",
  jpeg: "file-ic--pink",
  gif: "file-ic--pink",
  webp: "file-ic--pink",
  zip: "file-ic--lemon",
  ics: "file-ic--violet",
};

/** File-type tile used on attachment cards. */
export function FileIcon({ filename }: { filename: string }) {
  const ext = (filename.split(".").pop() ?? "").toLowerCase().slice(0, 4);
  const toneCls = FILE_TONE_CLS[ext] ?? "file-ic--plain";
  return (
    <span className={`file-ic ${toneCls}`} aria-hidden="true">
      {ext ? ext.toUpperCase() : "FILE"}
    </span>
  );
}

export function attachmentSizeLabel(contentType: string, size: number): string {
  return `${contentType} · ${formatBytes(size)}`;
}
