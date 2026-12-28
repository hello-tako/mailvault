import { createContext, useContext } from "react";
import { t } from "../../lib/i18n";
import { Avatar, Menu, type MenuItem } from "../ui";

/**
 * The signed-in account's menu (email · account · shortcuts · sign out). The desktop rail
 * shows it at its foot; on a phone there is no rail, so the list header carries the same
 * avatar top-right (Layout A phone). One source for both, provided by the app shell.
 */
export interface AccountMenuValue {
  name: string;
  email: string;
  avatarUrl?: string | null;
  items: MenuItem[];
}

export const AccountMenuContext = createContext<AccountMenuValue | null>(null);

export function PhoneAccountAvatar() {
  const account = useContext(AccountMenuContext);
  if (!account) return null;
  return (
    <span className="list-head-avatar">
      <Menu
        ariaLabel={t("nav.accountMenu")}
        triggerClassName="list-head-avatar-btn"
        label={<Avatar size="sm" name={account.name} src={account.avatarUrl ?? undefined} title={account.email} />}
        items={account.items}
      />
    </span>
  );
}
