import { useEffect, useId, useState } from "react";
import type { MailTemplate } from "@mailvault/shared";
import { api, ApiClientError, type Contact } from "../lib/api";
import { useAsync } from "../lib/useAsync";
import { useComposeDock } from "../lib/composeDock";
import { fullTime } from "../lib/format";
import { t } from "../lib/i18n";
import { Link } from "../lib/router";
import { MQ_MOBILE } from "../lib/breakpoints";
import { useMediaQuery } from "../lib/useMediaQuery";
import { ConfirmDialog, EmptyState, ErrorBanner, Loading } from "../components/ui";
import "../styles/mobile-quiet-signal-account.css";

type HubTab = "contacts" | "templates" | "calendar";

type DeleteTarget =
  | { kind: "contact"; id: string; label: string }
  | { kind: "template"; id: string; label: string };

/**
 * Phase 4: Contacts VIP Hub, Quick Canned Templates Manager, and Calendar RSVP Agenda.
 */
export function Contacts() {
  const fieldId = useId();
  const isPhoneWidth = useMediaQuery(MQ_MOBILE);
  const [tab, setTab] = useState<HubTab>("contacts");
  const [visited, setVisited] = useState<Record<HubTab, boolean>>({
    contacts: true,
    templates: false,
    calendar: false,
  });
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [vipOnly, setVipOnly] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [savingContact, setSavingContact] = useState(false);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [busyRowId, setBusyRowId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [phoneAddOpen, setPhoneAddOpen] = useState(false);

  // Add / edit contact form
  const [editingContactId, setEditingContactId] = useState<string | null>(null);
  const [cAddr, setCAddr] = useState("");
  const [cName, setCName] = useState("");
  const [cOrg, setCOrg] = useState("");
  const [cPhone, setCPhone] = useState("");
  const [cNote, setCNote] = useState("");
  const [cVip, setCVip] = useState(false);

  // Add / edit template form
  const [editingTemplateId, setEditingTemplateId] = useState<string | null>(null);
  const [editingTemplateOrigBody, setEditingTemplateOrigBody] = useState<string | null>(null);
  const [tName, setTName] = useState("");
  const [tSubject, setTSubject] = useState("");
  const [tBody, setTBody] = useState("");

  const { openCompose } = useComposeDock();

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(q.trim()), 220);
    return () => clearTimeout(timer);
  }, [q]);

  function selectTab(next: HubTab) {
    setTab(next);
    setVisited((prev) => (prev[next] ? prev : { ...prev, [next]: true }));
  }

  const contacts = useAsync(
    () => (visited.contacts ? api.listContacts(debouncedQ || undefined, vipOnly) : Promise.resolve(null)),
    [visited.contacts, debouncedQ, vipOnly],
  );
  const templates = useAsync(
    () => (visited.templates ? api.listTemplates() : Promise.resolve(null)),
    [visited.templates],
  );
  const events = useAsync(
    () => (visited.calendar ? api.listCalendarEvents(100) : Promise.resolve(null)),
    [visited.calendar],
  );

  function resetContactForm() {
    setEditingContactId(null);
    setCAddr("");
    setCName("");
    setCOrg("");
    setCPhone("");
    setCNote("");
    setCVip(false);
  }

  function startEditContact(ct: Contact) {
    setErr(null);
    setNotice(null);
    setEditingContactId(ct.id);
    if (isPhoneWidth) setPhoneAddOpen(true);
    setCAddr(ct.address);
    setCName(ct.name ?? "");
    setCOrg(ct.org ?? "");
    setCPhone(ct.phone ?? "");
    setCNote(ct.note ?? "");
    setCVip(ct.isVip);
  }

  function resetTemplateForm() {
    setEditingTemplateId(null);
    setEditingTemplateOrigBody(null);
    setTName("");
    setTSubject("");
    setTBody("");
  }

  function startEditTemplate(tpl: MailTemplate) {
    setErr(null);
    setNotice(null);
    setEditingTemplateId(tpl.id);
    setEditingTemplateOrigBody(tpl.bodyText);
    setTName(tpl.name);
    setTSubject(tpl.subject);
    setTBody(tpl.bodyText);
  }

  async function submitContact(e: React.FormEvent) {
    e.preventDefault();
    if (savingContact) return;
    if (!editingContactId && !cAddr.trim()) return;
    setSavingContact(true);
    setErr(null);
    setNotice(null);
    try {
      if (editingContactId) {
        await api.updateContact(editingContactId, {
          name: cName.trim() || null,
          org: cOrg.trim() || null,
          phone: cPhone.trim() || null,
          note: cNote.trim() || null,
          isVip: cVip,
        });
      } else {
        await api.saveContact({
          address: cAddr.trim(),
          name: cName.trim() || null,
          org: cOrg.trim() || null,
          phone: cPhone.trim() || null,
          note: cNote.trim() || null,
          isVip: cVip,
        });
      }
      resetContactForm();
      if (isPhoneWidth) setPhoneAddOpen(false);
      setNotice(t("common.saved"));
      contacts.reload();
    } catch (e2) {
      setErr(e2 instanceof ApiClientError ? e2.message : t("common.saveFail"));
    } finally {
      setSavingContact(false);
    }
  }

  async function toggleVip(ct: Contact) {
    if (busyRowId) return;
    setBusyRowId(ct.id);
    setErr(null);
    setNotice(null);
    try {
      await api.updateContact(ct.id, { isVip: !ct.isVip });
      contacts.reload();
    } catch (e) {
      setErr(e instanceof ApiClientError ? e.message : t("common.updateFail"));
    } finally {
      setBusyRowId(null);
    }
  }

  async function submitTemplate(e: React.FormEvent) {
    e.preventDefault();
    if (savingTemplate || !tName.trim()) return;
    setSavingTemplate(true);
    setErr(null);
    setNotice(null);
    try {
      if (editingTemplateId) {
        await api.updateTemplate(editingTemplateId, {
          name: tName.trim(),
          subject: tSubject,
          bodyText: tBody,
          ...(tBody !== editingTemplateOrigBody ? { bodyHtml: null } : {}),
        });
      } else {
        await api.createTemplate({
          name: tName.trim(),
          subject: tSubject,
          bodyText: tBody,
        });
      }
      resetTemplateForm();
      setNotice(t("composer.templateSaved"));
      templates.reload();
    } catch (e2) {
      setErr(e2 instanceof ApiClientError ? e2.message : t("common.saveFail"));
    } finally {
      setSavingTemplate(false);
    }
  }

  async function confirmDelete() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      if (deleteTarget.kind === "contact") {
        await api.deleteContact(deleteTarget.id);
        if (editingContactId === deleteTarget.id) resetContactForm();
        contacts.reload();
      } else {
        await api.deleteTemplate(deleteTarget.id);
        if (editingTemplateId === deleteTarget.id) resetTemplateForm();
        templates.reload();
      }
      setDeleteTarget(null);
      setDeleteError(null);
    } catch (e) {
      setDeleteError(e instanceof ApiClientError ? e.message : t("common.deleteFail"));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="page mobile-account-page mobile-contacts-page">
      <div className="page-head mobile-account-head">
        <h1>{t("hub.title")}</h1>
        <div className="tabs mobile-hub-tabs" role="tablist" aria-label={t("hub.title")}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "contacts"}
            className={tab === "contacts" ? "active" : ""}
            onClick={() => selectTab("contacts")}
          >
            {t("hub.tabContacts")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "templates"}
            className={tab === "templates" ? "active" : ""}
            onClick={() => selectTab("templates")}
          >
            {t("hub.tabTemplates")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "calendar"}
            className={tab === "calendar" ? "active" : ""}
            onClick={() => selectTab("calendar")}
          >
            {t("hub.tabCalendar")}
          </button>
        </div>
      </div>

      {notice ? <div className="banner ok" role="status">{notice}</div> : null}
      {err ? <ErrorBanner message={err} /> : null}

      {tab === "contacts" ? (
        <div className="stack mobile-account-stack" style={{ gap: 16 }}>
          <form id={isPhoneWidth ? `${fieldId}-contact-form` : undefined} className={`card stack${isPhoneWidth ? ` mobile-contact-form ${phoneAddOpen || editingContactId ? "is-open" : ""}` : ""}`} style={{ gap: 10 }} onSubmit={(e) => void submitContact(e)}>
            <b>{editingContactId ? t("hub.editContact") : t("hub.addContact")}</b>
            <div className="row wrap" style={{ gap: 8 }}>
              <label htmlFor={`${fieldId}-c-addr`} className="sr-only">
                {t("hub.contactEmail")}
              </label>
              <input
                id={`${fieldId}-c-addr`}
                className="search"
                type="email"
                required
                disabled={Boolean(editingContactId)}
                placeholder={t("hub.contactEmail")}
                value={cAddr}
                onChange={(e) => setCAddr(e.target.value)}
                style={{ flex: "1 1 220px" }}
              />
              <label htmlFor={`${fieldId}-c-name`} className="sr-only">
                {t("hub.contactName")}
              </label>
              <input
                id={`${fieldId}-c-name`}
                className="search"
                placeholder={t("hub.contactName")}
                value={cName}
                onChange={(e) => setCName(e.target.value)}
                style={{ flex: "1 1 180px" }}
              />
              <label htmlFor={`${fieldId}-c-org`} className="sr-only">
                {t("hub.contactOrg")}
              </label>
              <input
                id={`${fieldId}-c-org`}
                className="search"
                placeholder={t("hub.contactOrg")}
                value={cOrg}
                onChange={(e) => setCOrg(e.target.value)}
                style={{ flex: "1 1 160px" }}
              />
              <label htmlFor={`${fieldId}-c-phone`} className="sr-only">
                {t("hub.contactPhone")}
              </label>
              <input
                id={`${fieldId}-c-phone`}
                className="search"
                placeholder={t("hub.contactPhone")}
                value={cPhone}
                onChange={(e) => setCPhone(e.target.value)}
                style={{ flex: "1 1 140px" }}
              />
            </div>
            <div className="row spread wrap" style={{ gap: 8 }}>
              <label htmlFor={`${fieldId}-c-note`} className="sr-only">
                {t("hub.contactNote")}
              </label>
              <input
                id={`${fieldId}-c-note`}
                className="search"
                placeholder={t("hub.contactNote")}
                value={cNote}
                onChange={(e) => setCNote(e.target.value)}
                style={{ flex: "1 1 280px" }}
              />
              <label htmlFor={`${fieldId}-c-vip`} className="check small">
                <input
                  id={`${fieldId}-c-vip`}
                  type="checkbox"
                  checked={cVip}
                  onChange={(e) => setCVip(e.target.checked)}
                />
                ★ {t("hub.contactVip")}
              </label>
              <div className="row" style={{ gap: 6 }}>
                {editingContactId ? (
                  <button type="button" className="ghost small" disabled={savingContact} onClick={resetContactForm}>
                    {t("common.cancel")}
                  </button>
                ) : null}
                <button type="submit" className="primary small" disabled={savingContact || (!editingContactId && !cAddr.trim())}>
                  {savingContact ? t("common.working") : t("common.save")}
                </button>
              </div>
            </div>
          </form>

          <div className="row spread wrap mobile-contact-tools" style={{ gap: 8 }}>
            <label htmlFor={`${fieldId}-c-search`} className="sr-only">
              {t("common.search")}
            </label>
            <input
              id={`${fieldId}-c-search`}
              className="search"
              type="search"
              aria-label={t("common.search")}
              placeholder={t("common.search")}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              style={{ maxWidth: 320 }}
            />
            <div className="row" style={{ gap: 6 }}>
              {isPhoneWidth ? <button
                type="button"
                className="primary small mobile-add-contact"
                aria-expanded={phoneAddOpen}
                aria-controls={`${fieldId}-contact-form`}
                onClick={() => {
                  setErr(null);
                  setNotice(null);
                  if (editingContactId) resetContactForm();
                  setPhoneAddOpen((open) => !open);
                }}
              >
                {phoneAddOpen ? t("common.cancel") : t("hub.addContact")}
              </button> : null}
              <button
                type="button"
                className={`small ${!vipOnly ? "primary" : "ghost"}`}
                onClick={() => setVipOnly(false)}
              >
                {t("hub.allContacts")}
              </button>
              <button
                type="button"
                className={`small ${vipOnly ? "primary" : "ghost"}`}
                onClick={() => setVipOnly(true)}
              >
                ★ {t("hub.vipOnly")}
              </button>
            </div>
          </div>

          {contacts.error ? <ErrorBanner message={contacts.error} /> : null}
          {contacts.loading && !contacts.data && !contacts.error ? <Loading /> : null}
          {contacts.data && contacts.data.items.length === 0 ? (
            <EmptyState art="alias" title={t("hub.noContacts")} />
          ) : (
            <div className="stack mobile-contact-list" style={{ gap: 8 }}>
              {(contacts.data?.items ?? []).map((ct) => (
                <div key={ct.id} className="card row spread wrap mobile-contact-card" style={{ gap: 10 }}>
                  <div>
                    <div className="row" style={{ gap: 6, alignItems: "center" }}>
                      {ct.isVip ? <span className="pill accent">★ VIP</span> : null}
                      <b>{ct.name || ct.address}</b>
                      {ct.org ? <span className="faint">({ct.org})</span> : null}
                    </div>
                    <div className="addr muted" style={{ fontSize: 13 }}>
                      {ct.address}
                      {ct.phone ? ` | ${ct.phone}` : ""}
                    </div>
                    {ct.note ? (
                      <div className="faint" style={{ fontSize: 12, marginTop: 2 }}>
                        {ct.note}
                      </div>
                    ) : null}
                  </div>
                  <div className="row wrap" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="small primary"
                      onClick={() => openCompose({ initialTo: ct.address })}
                    >
                      {t("hub.composeTo")}
                    </button>
                    <button
                      type="button"
                      className="small"
                      disabled={savingContact || busyRowId === ct.id}
                      onClick={() => startEditContact(ct)}
                    >
                      {t("hub.editBtn")}
                    </button>
                    <button
                      type="button"
                      className="small"
                      disabled={busyRowId === ct.id}
                      onClick={() => void toggleVip(ct)}
                    >
                      {ct.isVip ? "★" : "☆"} VIP
                    </button>
                    <button
                      type="button"
                      className="small danger"
                      disabled={busyRowId === ct.id}
                      onClick={() => {
                        setDeleteError(null);
                        setDeleteTarget({ kind: "contact", id: ct.id, label: ct.name || ct.address });
                      }}
                    >
                      {t("common.delete")}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {tab === "templates" ? (
        <div className="stack" style={{ gap: 16 }}>
          <form className="card stack" style={{ gap: 10 }} onSubmit={(e) => void submitTemplate(e)}>
            <b>{editingTemplateId ? t("hub.editTemplate") : t("hub.addTemplate")}</b>
            <div className="row wrap" style={{ gap: 8 }}>
              <label htmlFor={`${fieldId}-t-name`} className="sr-only">
                {t("hub.templateName")}
              </label>
              <input
                id={`${fieldId}-t-name`}
                className="search"
                required
                placeholder={t("hub.templateName")}
                value={tName}
                onChange={(e) => setTName(e.target.value)}
                style={{ flex: "1 1 200px" }}
              />
              <label htmlFor={`${fieldId}-t-subject`} className="sr-only">
                {t("hub.templateSubject")}
              </label>
              <input
                id={`${fieldId}-t-subject`}
                className="search"
                placeholder={t("hub.templateSubject")}
                value={tSubject}
                onChange={(e) => setTSubject(e.target.value)}
                style={{ flex: "2 1 260px" }}
              />
            </div>
            <label htmlFor={`${fieldId}-t-body`} className="sr-only">
              {t("hub.templateBody")}
            </label>
            <textarea
              id={`${fieldId}-t-body`}
              className="search"
              rows={4}
              placeholder={t("hub.templateBody")}
              value={tBody}
              onChange={(e) => setTBody(e.target.value)}
              style={{ width: "100%" }}
            />
            <div className="row-end">
              {editingTemplateId ? (
                <button type="button" className="ghost small" disabled={savingTemplate} onClick={resetTemplateForm}>
                  {t("common.cancel")}
                </button>
              ) : null}
              <button type="submit" className="primary small" disabled={savingTemplate || !tName.trim()}>
                {savingTemplate ? t("common.working") : t("common.save")}
              </button>
            </div>
          </form>

          {templates.error ? <ErrorBanner message={templates.error} /> : null}
          {(templates.loading || !templates.data) && !templates.error ? <Loading /> : null}
          {templates.data && templates.data.items.length === 0 ? (
            <EmptyState art="mailbox" title={t("hub.noTemplates")} />
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {(templates.data?.items ?? []).map((tpl) => (
                <div key={tpl.id} className="card stack" style={{ gap: 6 }}>
                  <div className="row spread wrap">
                    <div>
                      <b>{tpl.name}</b>
                      {tpl.subject ? (
                        <span className="muted" style={{ marginLeft: 8, fontSize: 13 }}>
                          {tpl.subject}
                        </span>
                      ) : null}
                    </div>
                    <div className="row wrap" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="small primary"
                        onClick={() =>
                          openCompose({
                            initialSubject: tpl.subject,
                            initialBody: tpl.bodyText,
                            initialBodyHtml: tpl.bodyHtml ?? undefined,
                          })
                        }
                      >
                        {t("hub.composeTo")}
                      </button>
                      <button
                        type="button"
                        className="small"
                        disabled={savingTemplate}
                        onClick={() => startEditTemplate(tpl)}
                      >
                        {t("hub.editBtn")}
                      </button>
                      <button
                        type="button"
                        className="small danger"
                        onClick={() => {
                          setDeleteError(null);
                          setDeleteTarget({ kind: "template", id: tpl.id, label: tpl.name });
                        }}
                      >
                        {t("common.delete")}
                      </button>
                    </div>
                  </div>
                  <div className="muted" style={{ whiteSpace: "pre-wrap", fontSize: 13 }}>
                    {tpl.bodyText.slice(0, 300)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {tab === "calendar" ? (
        <div className="stack" style={{ gap: 10 }}>
          {events.error ? <ErrorBanner message={events.error} /> : null}
          {(events.loading || !events.data) && !events.error ? <Loading /> : null}
          {events.data && events.data.items.length === 0 ? (
            <EmptyState art="mailbox" title={t("hub.noEvents")} />
          ) : (
            (events.data?.items ?? []).map((ev) => (
              <div key={ev.id} className="card row spread wrap" style={{ gap: 10 }}>
                <div className="stack" style={{ gap: 4 }}>
                  <div className="row" style={{ gap: 8, alignItems: "center" }}>
                    <span
                      className={`pill ${
                        ev.status === "ACCEPTED"
                          ? "ready"
                          : ev.status === "DECLINED"
                            ? "error"
                            : "conflict"
                      }`}
                    >
                      {ev.status}
                    </span>
                    <b>{ev.summary || ev.eventUid}</b>
                  </div>
                  {ev.startsAt ? (
                    <div className="muted" style={{ fontSize: 13 }}>
                      🕒 {fullTime(ev.startsAt)}
                      {ev.endsAt ? ` → ${fullTime(ev.endsAt)}` : ""}
                    </div>
                  ) : null}
                  {ev.location ? (
                    <div className="faint" style={{ fontSize: 12 }}>
                      📍 {ev.location}
                    </div>
                  ) : null}
                  {ev.organizer ? (
                    <div className="faint addr" style={{ fontSize: 12 }}>
                      {t("msg.rsvpOrganizer", { email: ev.organizer })} | {fullTime(ev.respondedAt)}
                    </div>
                  ) : null}
                </div>
                <Link className="btn small" to={`/messages/${ev.messageId}`}>
                  {t("hub.openInvite")}
                </Link>
              </div>
            ))
          )}
        </div>
      ) : null}

      {deleteTarget ? (
        <ConfirmDialog
          title={
            deleteTarget.kind === "contact"
              ? t("hub.deleteContactTitle")
              : t("hub.deleteTemplateTitle")
          }
          confirmLabel={t("common.delete")}
          description={
            <>
              <div>
                {t("common.delete")} <strong>{deleteTarget.label}</strong>?
              </div>
              {deleteError ? (
                <div style={{ marginTop: 10 }}>
                  <ErrorBanner message={deleteError} />
                </div>
              ) : null}
            </>
          }
          onConfirm={() => void confirmDelete()}
          onClose={() => {
            setDeleteTarget(null);
            setDeleteError(null);
          }}
        />
      ) : null}
    </div>
  );
}
