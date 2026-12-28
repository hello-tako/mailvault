import { useId, useState } from "react";
import type { SaasSessionView, WorkspaceRole } from "@mailvault/shared";
import { api } from "../../lib/api";
import { relativeTime } from "../../lib/format";
import { lang, t } from "../../lib/i18n";
import { Link } from "../../lib/router";
import { useAsync } from "../../lib/useAsync";
import { Chip, ConfirmDialog, CopyButton, EmptyState, EntitlementErrorBanner, ErrorBanner, Loading, PageHeader, SectionCard } from "../../components/ui";

export function ConsoleTeam({ session }: { session: SaasSessionView | null }) {
  const members = useAsync(() => api.workspaceMembers(), []);
  const formId = useId();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<"admin" | "member">("member");
  const [busy, setBusy] = useState(false);
  const [resendingId, setResendingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errObj, setErrObj] = useState<unknown>(null);
  const [freshInvite, setFreshInvite] = useState<{
    email: string;
    inviteUrl: string;
    expiresAt?: string;
  } | null>(null);
  const [removeTarget, setRemoveTarget] = useState<{ userId: string; email: string } | null>(null);

  const callerRole = members.data?.workspace.role ?? session?.workspace?.role ?? "member";
  const canManage = callerRole === "owner" || callerRole === "admin";
  const selfUserId = session?.user?.id ?? null;
  const seats = members.data?.seats;
  const seatsFull = Boolean(seats && seats.used >= seats.limit);
  const invitations = members.data?.invitations ?? [];
  const activeLang: "en" | "vi" = lang() === "vi" ? "vi" : "en";

  async function handleInvite(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim() || !canManage) return;
    setBusy(true);
    setErrObj(null);
    setNotice(null);
    try {
      const added = await api.inviteWorkspaceMember({
        email: email.trim(),
        displayName: name.trim() || undefined,
        role,
        lang: activeLang,
      });
      setEmail("");
      setName("");
      if (added.inviteUrl) {
        setFreshInvite({
          email: added.email,
          inviteUrl: added.inviteUrl,
          expiresAt: added.expiresAt,
        });
      }
      setNotice(
        added.emailSent === false
          ? t("console.inviteCreatedNoMail", { email: added.email, role: added.role })
          : t("console.inviteSentOk", { email: added.email, role: added.role }),
      );
      members.reload();
    } catch (e2) {
      setErrObj(e2);
    } finally {
      setBusy(false);
    }
  }

  async function handleResendInvite(invitationId: string) {
    setResendingId(invitationId);
    setErrObj(null);
    setNotice(null);
    try {
      const resent = await api.resendWorkspaceInvitation(invitationId, activeLang);
      if (resent.inviteUrl) {
        setFreshInvite({
          email: resent.email,
          inviteUrl: resent.inviteUrl,
          expiresAt: resent.expiresAt,
        });
      }
      setNotice(t("team.inviteResent", { email: resent.email }));
      members.reload();
    } catch (e2) {
      setErrObj(e2);
    } finally {
      setResendingId(null);
    }
  }

  async function handleRevokeInvite(invitationId: string) {
    setBusy(true);
    setErrObj(null);
    setNotice(null);
    try {
      await api.revokeWorkspaceInvitation(invitationId);
      setNotice(t("console.inviteRevoked"));
      members.reload();
    } catch (e2) {
      setErrObj(e2);
    } finally {
      setBusy(false);
    }
  }

  async function handleRoleChange(userId: string, memberEmail: string, nextRole: WorkspaceRole) {
    setBusy(true);
    setErrObj(null);
    setNotice(null);
    try {
      await api.updateWorkspaceMemberRole(userId, nextRole);
      setNotice(t("console.memberRoleUpdated", { email: memberEmail, role: nextRole }));
      members.reload();
    } catch (e2) {
      setErrObj(e2);
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveMember() {
    if (!removeTarget) return;
    const target = removeTarget;
    setRemoveTarget(null);
    setBusy(true);
    setErrObj(null);
    setNotice(null);
    try {
      await api.removeWorkspaceMember(target.userId);
      setNotice(t("console.memberRemoved", { email: target.email }));
      members.reload();
    } catch (e2) {
      setErrObj(e2);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page stack g-16">
      <PageHeader
        title={t("cloud.teamTitle")}
        lede={t("cloud.teamIntro")}
        actions={
          seats ? (
            <Chip tone={seatsFull ? "coral" : "mint"}>
              {t("console.seatsCounter", { used: seats.used, limit: seats.limit })}
            </Chip>
          ) : null
        }
      />

      {notice ? <div className="banner ok" role="status">{notice}</div> : null}
      {errObj ? <EntitlementErrorBanner error={errObj} /> : null}

      {seatsFull && seats ? (
        <div
          className="banner warn row spread wrap g-10"
          role="status"
        >
          <div className="stack g-2">
            <b>{t("team.seatsFullTitle", { used: seats.used, limit: seats.limit })}</b>
            <span className="t-sm">{t("team.seatsFullDesc")}</span>
          </div>
          <Link to="/settings/billing?plan=TEAM" className="btn primary small">
            {t("billing.upgradeQuotaCta")}
          </Link>
        </div>
      ) : null}

      {freshInvite ? (
        <div
          className="banner ok stack g-8 col items-stretch"
          role="status"
        >
          <div className="row spread wrap g-8">
            <b>{t("team.inviteLinkCalloutTitle", { email: freshInvite.email })}</b>
            <CopyButton text={freshInvite.inviteUrl} label={t("team.copyInvite")} small />
          </div>
          <code className="mono-box break-all">
            {freshInvite.inviteUrl}
          </code>
          <span className="faint t-xs">
            {t("team.inviteLinkCalloutDesc")}
          </span>
        </div>
      ) : null}

      {canManage ? (
        <SectionCard title={t("cloud.inviteBtn")}>
          <form className="invite-form" onSubmit={(e) => void handleInvite(e)}>
            <div className="field">
              <label htmlFor={`${formId}-email`}>{t("cloud.inviteEmail")}</label>
              <input
                id={`${formId}-email`}
                type="email"
                required
                placeholder="teammate@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor={`${formId}-name`}>{t("cloud.inviteName")}</label>
              <input
                id={`${formId}-name`}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor={`${formId}-role`}>{t("cloud.inviteRole")}</label>
              <select
                id={`${formId}-role`}
                value={role}
                onChange={(e) => setRole(e.target.value as "admin" | "member")}
              >
                <option value="member">member</option>
                <option value="admin">admin</option>
              </select>
            </div>
            <button type="submit" className="primary" disabled={busy || !email.trim()}>
              {t("cloud.inviteBtn")}
            </button>
          </form>
        </SectionCard>
      ) : null}


        {members.error && members.data ? <ErrorBanner message={members.error} /> : null}
        {members.loading && !members.data ? (
          <Loading />
        ) : members.error && !members.data ? (
          <ErrorBanner message={members.error} />
        ) : (members.data?.items?.length ?? 0) === 0 ? (
          <EmptyState art="alias" title={t("cloud.noMembers")} />
        ) : (
          <div className="table-wrap" role="region" aria-label={t("stg.members")} tabIndex={0}>
            <table>
              <thead>
                <tr>
                  <th>{t("console.colEmail")}</th>
                  <th>{t("console.colName")}</th>
                  <th>{t("console.colRole")}</th>
                  <th>{t("console.colJoined")}</th>
                  {canManage ? <th>{t("billing.colAction")}</th> : null}
                </tr>
              </thead>
              <tbody>
                {members.data!.items.map((m) => {
                  const isSelf = selfUserId === m.userId;
                  const canEditRow =
                    canManage && !isSelf && (callerRole === "owner" || m.role !== "owner");
                  return (
                    <tr key={m.userId}>
                      <td className="addr">{m.email}</td>
                      <td>{m.displayName ?? "-"}</td>
                      <td>
                        {canEditRow ? (
                          <select className="w-auto minw-100"
                            aria-label={`${m.email} role`}
                            value={m.role}
                            disabled={busy}
                            onChange={(e) =>
                              void handleRoleChange(m.userId, m.email, e.target.value as WorkspaceRole)
                            }
                          >
                            <option value="member">member</option>
                            <option value="admin">admin</option>
                            {callerRole === "owner" ? <option value="owner">owner</option> : null}
                          </select>
                        ) : (
                          <span className={`pill ${m.role === "owner" ? "ready" : m.role === "admin" ? "accent" : "neutral"}`}>
                            {m.role}
                          </span>
                        )}
                      </td>
                      <td className="faint">{relativeTime(m.createdAt)}</td>
                      {canManage ? (
                        <td>
                          {canEditRow ? (
                            <button
                              type="button"
                              className="ghost small"
                              disabled={busy}
                              onClick={() => setRemoveTarget({ userId: m.userId, email: m.email })}
                            >
                              {t("common.remove")}
                            </button>
                          ) : null}
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

      {canManage && invitations.length > 0 ? (
        <SectionCard title={t("console.pendingInvitesTitle")} flush>
          <div className="table-wrap table-wrap--bare">
            <table>
              <thead>
                <tr>
                  <th>{t("console.colEmail")}</th>
                  <th>{t("console.colRole")}</th>
                  <th>{t("console.colStatus")}</th>
                  <th>{t("billing.colAction")}</th>
                </tr>
              </thead>
              <tbody>
                {invitations.map((inv) => (
                  <tr key={inv.id}>
                    <td className="addr">{inv.email}</td>
                    <td><span className="pill neutral">{inv.role}</span></td>
                    <td className="faint">{t("billing.expiresAt", { at: relativeTime(inv.expiresAt) })}</td>
                    <td>
                      <div className="row wrap g-6">
                        <button
                          type="button"
                          className="small"
                          disabled={busy || resendingId === inv.id}
                          onClick={() => void handleResendInvite(inv.id)}
                        >
                          {resendingId === inv.id ? t("common.working") : t("team.resendInvite")}
                        </button>
                        <button
                          type="button"
                          className="ghost small"
                          disabled={busy || resendingId === inv.id}
                          onClick={() => void handleRevokeInvite(inv.id)}
                        >
                          {t("console.revokeInvite")}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </SectionCard>
      ) : null}

      {removeTarget ? (
        <ConfirmDialog
          title={t("console.removeMemberTitle")}
          description={t("console.removeMemberDesc", { email: removeTarget.email })}
          confirmLabel={t("console.removeMemberBtn")}
          danger
          onClose={() => setRemoveTarget(null)}
          onConfirm={() => void handleRemoveMember()}
        />
      ) : null}
    </div>
  );
}
