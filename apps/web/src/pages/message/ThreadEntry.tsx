import { fullTime } from "../../lib/format";
import { t } from "../../lib/i18n";

export function ThreadEntry({
  outgoing,
  label,
  subject,
  when,
}: {
  outgoing: boolean;
  label: string;
  subject: string | null;
  when: string;
}) {
  return (
    <>
      <span className={`thread-dir ${outgoing ? "out" : ""}`}>{outgoing ? "↗" : "↘"}</span>
      <span className="thread-who">{label}</span>
      <span className="thread-preview">{subject || t("inbox.noSubject")}</span>
      <span className="thread-time faint">{fullTime(when)}</span>
    </>
  );
}
