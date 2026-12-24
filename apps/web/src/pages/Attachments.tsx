import { useEffect, useMemo, useState } from "react";
import type { Attachment, MessageDetail, MessageSummary } from "@mailvault/shared";
import { attachmentHref } from "../lib/api";
import { formatBytes, fullTime, senderName } from "../lib/format";
import { ErrorBanner, Loading } from "../components/ui";
import "../styles/attachments-mobile.css";

type AttachmentItem = Attachment & {
  messageId: string;
  subject: string | null;
  sender: string;
  receivedAt: string;
  preview: string | null;
};

type AttachmentFilter = "all" | "images" | "documents";
type MessageListResponse = { items: MessageSummary[]; nextCursor?: string | null };

const RECENT_MESSAGE_LIMIT = 24;
const DETAIL_CONCURRENCY = 2;
const IMAGE_MIME = /^image\//i;
const DOCUMENT_MIME =
  /^(application\/pdf|application\/(msword|vnd\.openxmlformats-officedocument|vnd\.ms-|zip|x-7z-compressed)|text\/plain|text\/csv)$/i;

async function fetchJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal, redirect: "manual" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as T;
}

function fileKind(contentType: string): "image" | "document" | "other" {
  if (IMAGE_MIME.test(contentType.trim())) return "image";
  if (DOCUMENT_MIME.test(contentType.trim())) return "document";
  return "other";
}

function FileGlyph({ kind }: { kind: "image" | "document" | "other" }) {
  return (
    <span
      className={`attachments-glyph ${kind === "image" ? "attachments-glyph--image" : kind === "document" ? "attachments-glyph--document" : "attachments-glyph--other"}`}
      aria-hidden="true"
    >
      {kind === "image" ? "IMG" : kind === "document" ? "DOC" : "FILE"}
    </span>
  );
}

async function hydrateAttachments(
  messages: MessageSummary[],
  signal: AbortSignal,
): Promise<AttachmentItem[]> {
  const output: AttachmentItem[] = [];
  let cursor = 0;

  async function worker() {
    while (cursor < messages.length) {
      const message = messages[cursor++];
      if (!message) continue;
      const detail = await fetchJson<MessageDetail>(
        `/api/messages/${encodeURIComponent(message.id)}`,
        signal,
      );
      for (const attachment of detail.attachments ?? []) {
        output.push({
          ...attachment,
          messageId: detail.id,
          subject: detail.subject,
          sender: senderName(detail.headerFrom, detail.envelopeFrom),
          receivedAt: detail.receivedAt,
          preview: detail.preview,
        });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(DETAIL_CONCURRENCY, messages.length) }, worker));
  return output.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
}

export function Attachments() {
  const [items, setItems] = useState<AttachmentItem[]>([]);
  const [filter, setFilter] = useState<AttachmentFilter>("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [scope, setScope] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setError(null);

    void fetchJson<MessageListResponse>(
      `/api/messages?filter=all&archived=all&direction=all&threaded=false&limit=${RECENT_MESSAGE_LIMIT}`,
      controller.signal,
    )
      .then((response) =>
        hydrateAttachments(
          response.items.filter((message) => message.attachmentCount > 0),
          controller.signal,
        ),
      )
      .then((attachments) => {
        if (!active) return;
        setItems(attachments);
        setScope(RECENT_MESSAGE_LIMIT);
      })
      .catch((reason: unknown) => {
        if (!active || (reason instanceof DOMException && reason.name === "AbortError")) return;
        setError(reason instanceof Error ? reason.message : "Không thể tải tệp đính kèm.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  const visibleItems = useMemo(
    () =>
      items.filter((item) => {
        const kind = fileKind(item.contentType);
        return filter === "all" || (filter === "images" ? kind === "image" : kind === "document");
      }),
    [filter, items],
  );

  return (
    <main className="attachments-page">
      <header className="attachments-header">
        <div>
          <p className="attachments-eyebrow">MailVault</p>
          <h1>Tệp đính kèm</h1>
          <p className="attachments-scope">
            {loading
              ? "Đang kiểm tra thư gần đây…"
              : `${items.length} tệp từ tối đa ${scope} thư gần đây`}
          </p>
        </div>
      </header>

      <div className="attachments-filters" role="group" aria-label="Lọc tệp đính kèm">
        {(
          [
            ["all", "Tất cả tệp"],
            ["images", "Hình ảnh"],
            ["documents", "Tài liệu"],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            className={`attachments-filter${filter === value ? " is-active" : ""}`}
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
          >
            {label}
          </button>
        ))}
      </div>

      {loading ? <Loading label="Đang tải tệp đính kèm…" /> : null}
      {error ? <ErrorBanner message={error} /> : null}
      {!loading && !error && visibleItems.length === 0 ? (
        <div className="attachments-empty">
          <strong>
            {items.length === 0 ? "Chưa tìm thấy tệp đính kèm" : "Không có tệp phù hợp"}
          </strong>
          <span>
            {items.length === 0
              ? "Metadata tệp được lấy từ chi tiết các thư gần đây."
              : "Thử bộ lọc khác để xem các tệp đã được API trả về."}
          </span>
        </div>
      ) : null}

      <ul className="attachments-list" aria-label="Danh sách tệp đính kèm">
        {visibleItems.map((item) => {
          const kind = fileKind(item.contentType);
          const downloadUrl = item.downloadPath || attachmentHref(item.messageId, item.id);
          return (
            <li key={`${item.messageId}:${item.id}`} className="attachments-card">
              {kind === "image" ? (
                <img
                  className="attachments-thumb"
                  src={`${downloadUrl}${downloadUrl.includes("?") ? "&" : "?"}inline=1`}
                  alt=""
                  loading="lazy"
                />
              ) : (
                <FileGlyph kind={kind} />
              )}
              <div className="attachments-card-main">
                <a className="attachments-name" href={downloadUrl} download={item.filename}>
                  {item.filename}
                </a>
                <span className="attachments-sender">
                  {item.sender || "Người gửi không xác định"}
                </span>
                <span className="attachments-preview">
                  {item.preview || item.contentType || "Không có mô tả"}
                </span>
              </div>
              <div className="attachments-card-meta">
                <span>{formatBytes(item.size)}</span>
                <time dateTime={item.receivedAt}>{fullTime(item.receivedAt)}</time>
              </div>
            </li>
          );
        })}
      </ul>

      {!loading && !error ? (
        <p className="attachments-api-note">
          Phạm vi: API hiện không có endpoint liệt kê toàn bộ attachment; trang này lấy danh sách
          thư thật rồi hydrate detail tuần tự giới hạn đồng thời.
        </p>
      ) : null}
    </main>
  );
}
