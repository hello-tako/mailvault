import { useEffect, useState } from "react";
import type { Attachment } from "@mailvault/shared";
import { attachmentHref } from "../../lib/api";
import { t } from "../../lib/i18n";
import { Loading, Modal } from "../ui";

const RASTER_RE = /^image\/(png|jpeg|gif|webp|avif)$/i;
const TEXT_RE = /^(text\/|application\/json|application\/xml|message\/rfc822)/i;
const TEXT_EXT_RE = /\.(txt|md|csv|json|xml|log|eml|ics|vcf)$/i;
const MAX_PREVIEW_BYTES = 10 * 1024 * 1024;

/**
 * Phase 4: Inline Attachment Previewer for images, PDFs, text/JSON/CSV, and `.eml` files.
 * Streams through the existing same-origin authenticated attachment endpoint without leaking URLs.
 */
export function AttachmentPreviewModal({
  messageId,
  attachment,
  onClose,
}: {
  messageId: string;
  attachment: Attachment;
  onClose: () => void;
}) {
  const mime = (attachment.contentType || "").split(";")[0]?.trim().toLowerCase() ?? "";
  const withinLimit = attachment.size <= MAX_PREVIEW_BYTES;
  const isImage = withinLimit && RASTER_RE.test(mime);
  const isPdf = withinLimit && (mime === "application/pdf" || /\.pdf$/i.test(attachment.filename));
  const isText = withinLimit && (TEXT_RE.test(mime) || TEXT_EXT_RE.test(attachment.filename));

  const [loading, setLoading] = useState(isPdf || isText);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isPdf && !isText) return;
    let active = true;
    let createdBlobUrl: string | null = null;
    setLoading(true);
    setError(null);
    const href = attachmentHref(messageId, attachment.id);

    void fetch(href)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (isPdf) {
          const buf = await res.arrayBuffer();
          if (!active) return;
          const header = new TextDecoder("ascii").decode(new Uint8Array(buf, 0, Math.min(5, buf.byteLength)));
          if (header !== "%PDF-") {
            throw new Error(t("msg.previewUnsupported"));
          }
          createdBlobUrl = URL.createObjectURL(new Blob([buf], { type: "application/pdf" }));
          setPdfUrl(createdBlobUrl);
        } else {
          const txt = await res.text();
          if (active) setTextContent(txt.slice(0, 120_000));
        }
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : t("common.error"));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
    };
  }, [messageId, attachment.id, isPdf, isText]);

  const downloadUrl = attachmentHref(messageId, attachment.id);

  return (
    <Modal title={t("msg.previewTitle", { name: attachment.filename })} onClose={onClose}>
      <div className="stack" style={{ gap: 12 }}>
        {loading ? <Loading /> : null}
        {error ? <div className="banner error">{error}</div> : null}

        {isImage ? (
          <div style={{ textAlign: "center", overflow: "auto", maxHeight: "70dvh" }}>
            <img
              src={`${downloadUrl}?inline=1`}
              alt={attachment.filename}
              style={{ maxWidth: "100%", height: "auto", borderRadius: 8 }}
            />
          </div>
        ) : isPdf && pdfUrl ? (
          <object
            className="preview-frame"
            data={pdfUrl}
            type="application/pdf"
            aria-label={attachment.filename}
          >
            <p className="muted">{t("msg.previewUnsupported")}</p>
          </object>
        ) : isText && textContent !== null ? (
          <pre
            className="text-plain"
            style={{ maxHeight: "65dvh", overflow: "auto", margin: 0, whiteSpace: "pre-wrap" }}
          >
            {textContent}
          </pre>
        ) : !loading && !error ? (
          <p className="muted">{t("msg.previewUnsupported")}</p>
        ) : null}

        <div className="row-end">
          <a className="btn small primary" href={downloadUrl} rel="noreferrer">
            {t("msg.download")}
          </a>
          <button type="button" className="small" onClick={onClose}>
            {t("common.close")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
