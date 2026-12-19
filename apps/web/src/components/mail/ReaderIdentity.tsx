import type { ReactNode } from "react";

/** Compact sender identity shared by the owner and BYOC readers. Details stay collapsed on phones. */
export function ReaderIdentity({
  sender,
  address,
  timeLabel,
  timeIso,
  verifiedNode,
  detailsLabel,
  details,
  open = false,
}: {
  sender: string;
  address?: string | null;
  timeLabel: string;
  timeIso?: string | null;
  verifiedNode?: ReactNode;
  detailsLabel: string;
  details?: ReactNode;
  open?: boolean;
}) {
  const timestamp = <time className="reader-identity-time" dateTime={timeIso ?? undefined}>{timeLabel}</time>;
  const initials = sender
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => [...part][0]?.toUpperCase() ?? "")
    .join("") || "?";

  return (
    <div className="reader-identity">
      <span className="reader-identity-avatar" aria-hidden="true">{initials}</span>
      <div className="reader-identity-main">
        <div className="reader-identity-top">
          <strong className="reader-identity-sender" dir="auto">{sender}</strong>
          {verifiedNode}
        </div>
        {address ? <span className="reader-identity-address" dir="ltr">&lt;{address}&gt;</span> : null}
      </div>
      {open || !details ? timestamp : null}
      {details ? (
        <details className="reader-identity-details" open={open}>
          <summary>{!open && timestamp}<span>{detailsLabel}</span></summary>
          <div className="reader-identity-details-body">{details}</div>
        </details>
      ) : null}
    </div>
  );
}
