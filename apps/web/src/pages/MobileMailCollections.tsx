import { useEffect, useMemo, useState } from "react";
import { api, attachmentHref, listMobileDrafts, type Draft } from "../lib/api";
import { useComposeDock } from "../lib/composeDock";
import { useLang } from "../lib/i18n";
import { Link } from "../lib/router";
import "../styles/mobile-quiet-signal-collections.css";

type CollectionKind = "drafts" | "attachments";
type AttachmentFilter = "all" | "images" | "documents";

type AttachmentRow = {
  messageId: string;
  attachmentId: string;
  filename: string;
  contentType: string;
  size: number;
  sender: string;
  subject: string;
  preview: string;
  receivedAt: string;
};

function savedAge(iso: string, isVi: boolean): string {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60_000));
  if (minutes < 1) return isVi ? "Vừa lưu" : "Saved just now";
  if (minutes < 60) return isVi ? `Đã lưu ${minutes} phút trước` : `Saved ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return isVi ? `Đã lưu ${hours} giờ trước` : `Saved ${hours} hr ago`;
  const days = Math.floor(hours / 24);
  return isVi ? `Đã lưu ${days} ngày trước` : `Saved ${days} days ago`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

function fileKind(contentType: string, filename: string): "image" | "document" {
  if (contentType.toLowerCase().startsWith("image/")) return "image";
  const extension = filename.split(".").pop()?.toLowerCase() ?? "";
  return ["png", "jpg", "jpeg", "gif", "webp", "heic", "svg"].includes(extension)
    ? "image"
    : "document";
}

function fileBadge(filename: string, contentType: string): string {
  const extension = filename.split(".").pop()?.replace(/[^a-z0-9]/gi, "").slice(0, 4) ?? "";
  if (extension) return extension.toUpperCase();
  return contentType.startsWith("image/") ? "IMG" : "FILE";
}

function formatDate(iso: string, isVi: boolean): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(isVi ? "vi-VN" : "en-GB", {
    day: "numeric",
    month: "short",
  }).format(date);
}

export function MobileMailCollections({ kind }: { kind: CollectionKind }) {
  const language = useLang();
  const isVi = language === "vi";
  const { openCompose } = useComposeDock();
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [attachments, setAttachments] = useState<AttachmentRow[]>([]);
  const [filter, setFilter] = useState<AttachmentFilter>("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);

    if (kind === "drafts") {
      void listMobileDrafts()
        .then(({ items }) => {
          if (active) setDrafts(items);
        })
        .catch((cause: unknown) => {
          if (active) setError(cause instanceof Error ? cause.message : isVi ? "Không tải được bản nháp." : "Could not load drafts.");
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    } else {
      void (async () => {
        try {
          const list = await api.listMessages({ q: "has:attachment", limit: 20 });
          const details = await Promise.all(
            list.items.map(async (item) => {
              try {
                return await api.getMessage(item.id);
              } catch {
                return null;
              }
            }),
          );
          if (!active) return;
          const rows = details.flatMap((message) =>
            message
              ? message.attachments.map((attachment) => ({
                  messageId: message.id,
                  attachmentId: attachment.id,
                  filename: attachment.filename,
                  contentType: attachment.contentType,
                  size: attachment.size,
                  sender: message.headerFrom || message.envelopeFrom,
                  subject: message.subject || (isVi ? "Không có tiêu đề" : "No subject"),
                  preview: message.preview || message.textBody || "",
                  receivedAt: message.receivedAt,
                }))
              : [],
          );
          rows.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
          setAttachments(rows);
        } catch (cause) {
          if (active) setError(cause instanceof Error ? cause.message : isVi ? "Không tải được tệp đính kèm." : "Could not load attachments.");
        } finally {
          if (active) setLoading(false);
        }
      })();
    }

    return () => {
      active = false;
    };
  }, [isVi, kind]);

  const visibleAttachments = useMemo(
    () =>
      attachments.filter((item) => {
        const category = fileKind(item.contentType, item.filename);
        return filter === "all" || (filter === "images" && category === "image") || (filter === "documents" && category === "document");
      }),
    [attachments, filter],
  );

  const copy = isVi
    ? {
        drafts: "Bản nháp",
        attachments: "Tệp đính kèm",
        noRecipient: "Chưa có người nhận",
        noSubject: "Không có tiêu đề",
        continueDraft: "Tiếp tục bản nháp",
        emptyDrafts: "Chưa có bản nháp nào.",
        recentFiles: (count: number) => `${count} tệp từ thư gần đây`,
        allFiles: "Tất cả tệp",
        images: "Hình ảnh",
        documents: "Tài liệu",
        emptyFiles: "Không có tệp phù hợp.",
        loading: "Đang tải…",
      }
    : {
        drafts: "Drafts",
        attachments: "Attachments",
        noRecipient: "No recipient",
        noSubject: "No subject",
        continueDraft: "Continue draft",
        emptyDrafts: "No drafts yet.",
        recentFiles: (count: number) => `${count} files from recent mail`,
        allFiles: "All files",
        images: "Images",
        documents: "Documents",
        emptyFiles: "No matching files.",
        loading: "Loading…",
      };

  const newestDraft = drafts[0];
  const title = kind === "drafts" ? copy.drafts : copy.attachments;

  return (
    <section className="mobile-collection-page" aria-label={title}>
      <header className="mobile-collection-heading">
        <div>
          <h1>{title}</h1>
          {kind === "attachments" ? <p>{copy.recentFiles(attachments.length)}</p> : null}
        </div>
        {kind === "drafts" ? (
          <span className="mobile-collection-count">
            {drafts.length} {isVi ? "bản nháp" : drafts.length === 1 ? "draft" : "drafts"}
          </span>
        ) : null}
      </header>

      {kind === "attachments" ? (
        <div className="mobile-attachment-filters" role="group" aria-label={isVi ? "Lọc tệp" : "Filter files"}>
          {(
            [
              ["all", copy.allFiles],
              ["images", copy.images],
              ["documents", copy.documents],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className={`mobile-attachment-filter${filter === value ? " is-active" : ""}`}
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}

      {error ? <div className="mobile-collection-error" role="alert">{error}</div> : null}
      {loading ? (
        <div className="mobile-collection-loading" role="status" aria-live="polite">{copy.loading}</div>
      ) : kind === "drafts" ? (
        drafts.length > 0 ? (
          <>
            <div className="mobile-draft-list">
              {drafts.map((draft, index) => {
                const preview = draft.text?.trim().replace(/\s+/g, " ") ?? "";
                return (
                  <button
                    key={draft.id}
                    type="button"
                    className="mobile-draft-row"
                    onClick={() => openCompose({ draftSlotId: draft.id })}
                    aria-label={`${copy.continueDraft}: ${draft.subject || copy.noSubject}`}
                  >
                    <span className="mobile-draft-avatar" data-tone={index % 4} aria-hidden="true" />
                    <span className="mobile-draft-copy">
                      <span className="mobile-draft-recipient">{draft.to?.trim() || copy.noRecipient}</span>
                      <span className="mobile-draft-subject">{draft.subject || copy.noSubject}</span>
                      {preview ? <span className="mobile-draft-preview">{preview}</span> : null}
                      <span className="mobile-draft-age">{savedAge(draft.updatedAt, isVi)}</span>
                    </span>
                    <span className="mobile-draft-mark" aria-hidden="true">▤</span>
                  </button>
                );
              })}
            </div>
            {newestDraft ? (
              <button
                type="button"
                className="mobile-collection-primary"
                onClick={() => openCompose({ draftSlotId: newestDraft.id })}
              >
                <span aria-hidden="true">✎</span>
                {copy.continueDraft}
              </button>
            ) : null}
          </>
        ) : (
          <div className="mobile-collection-empty">{copy.emptyDrafts}</div>
        )
      ) : visibleAttachments.length > 0 ? (
        <div className="mobile-attachment-list">
          {visibleAttachments.map((item) => {
            const kindClass = fileKind(item.contentType, item.filename);
            return (
              <article className="mobile-attachment-card" key={`${item.messageId}-${item.attachmentId}`}>
                <a
                  className="mobile-file-badge"
                  data-file-kind={kindClass}
                  href={attachmentHref(item.messageId, item.attachmentId)}
                  download={item.filename}
                  aria-label={item.filename}
                  title={item.filename}
                >
                  <span className="mobile-file-glyph" aria-hidden="true">▤</span>
                  <span className="mobile-file-badge-label">{fileBadge(item.filename, item.contentType)}</span>
                </a>
                <div className="mobile-attachment-details">
                  <a
                    className="mobile-attachment-name"
                    href={attachmentHref(item.messageId, item.attachmentId)}
                    download={item.filename}
                  >
                    {item.filename}
                  </a>
                  <Link className="mobile-attachment-sender" to={`/messages/${encodeURIComponent(item.messageId)}`}>
                    {item.sender}
                  </Link>
                  <Link className="mobile-attachment-subject" to={`/messages/${encodeURIComponent(item.messageId)}`}>
                    {item.subject}
                  </Link>
                  {item.preview ? <p className="mobile-attachment-preview">{item.preview}</p> : null}
                </div>
                <div className="mobile-attachment-meta">
                  <span>{formatBytes(item.size)}</span>
                  <time dateTime={item.receivedAt}>{formatDate(item.receivedAt, isVi)}</time>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <div className="mobile-collection-empty">{copy.emptyFiles}</div>
      )}
    </section>
  );
}
