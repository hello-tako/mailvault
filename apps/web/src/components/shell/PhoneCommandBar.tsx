import { t } from "../../lib/i18n";
import { IconCompose, IconSearch } from "../Icons";

/**
 * Phone navigation: no tab bar. One "search or type a command" field that opens the
 * command sheet (folders, addresses, settings, search), and the compose button beside it.
 * The list reserves the bar's height at its foot, so neither ever sits on a row.
 */
export function PhoneCommandBar({
  canCompose,
  onOpen,
  onCompose,
}: {
  canCompose: boolean;
  onOpen: () => void;
  onCompose: () => void;
}) {
  return (
    <div className="phone-cmdbar" role="toolbar" aria-label={t("nav.mobileNav")}>
      <button type="button" className="phone-cmdbar-field" onClick={onOpen} aria-haspopup="dialog">
        <IconSearch size={17} />
        <span>{t("shell.searchOrCommand")}</span>
      </button>
      {canCompose ? (
        <button
          type="button"
          className="phone-cmdbar-compose"
          aria-label={t("inbox.compose")}
          title={t("inbox.compose")}
          onClick={onCompose}
        >
          <IconCompose size={20} />
        </button>
      ) : null}
    </div>
  );
}
