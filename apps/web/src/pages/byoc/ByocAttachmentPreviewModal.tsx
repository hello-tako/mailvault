import { useEffect, useState } from "react";
import type { ByocMailboxAttachment } from "@mailvault/shared";
import { api } from "../../lib/api";
import { t } from "../../lib/i18n";
import { ErrorBanner, Loading, Modal } from "../../components/ui";
import { MAX_PREVIEW_BYTES, RASTER_RE, TEXT_EXT_RE, TEXT_RE } from "./helpers";

export function ByocAttachmentPreviewModal({
  messageId,
  attachment,
  onClose,
}: {
  messageId: string;
  attachment: ByocMailboxAttachment;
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
    const href = api.byocAttachmentInlineHref(messageId, attachment.id);

    void fetch(href)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (isPdf) {
          const buf = await res.arrayBuffer();
          if (!active) return;
          const header = new TextDecoder("ascii").decode(
            new Uint8Array(buf, 0, Math.min(5, buf.byteLength)),
          );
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

  const inlineUrl = api.byocAttachmentInlineHref(messageId, attachment.id);
  const downloadUrl = api.byocAttachmentHref(messageId, attachment.id);

  return (
    <Modal title={t("msg.previewTitle", { name: attachment.filename })} onClose={onClose}>
      <div className="stack g-12">
        {loading ? <Loading /> : null}
        {error ? <ErrorBanner message={error} /> : null}

        {isImage ? (
          <div className="text-center ov-auto maxh-70vh">
            <img className="maxw-full h-auto rounded"
              src={inlineUrl}
              alt={attachment.filename}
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
            className="text-plain maxh-65vh ov-auto m-0 pre-wrap"
          >
            {textContent}
          </pre>
        ) : !loading && !error ? (
          <p className="muted">{t("msg.previewUnsupported")}</p>
        ) : null}

        <div className="row-end">
          <a className="btn small primary" href={downloadUrl} download={attachment.filename}>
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
