import { useEffect, useId, useState } from "react";
import type { MailTemplate } from "@mailvault/shared";
import { api, ApiClientError, type Contact } from "../lib/api";
import { useAsync } from "../lib/useAsync";
import { useComposeDock } from "../lib/composeDock";
import { fullTime } from "../lib/format";
import { t } from "../lib/i18n";
import { Link } from "../lib/router";
import { ConfirmDialog, EmptyState, ErrorBanner, Loading, Monogram, PageHeader } from "../components/ui";

type HubTab = "contacts" | "templates" | "calendar";

type DeleteTarget =
  | { kind: "contact"; id: string; label: string }
  | { kind: "template"; id: string; label: string };

/**
 * Phase 4: Contacts VIP Hub, Quick Canned Templates Manager, and Calendar RSVP Agenda.
 */
export function Contacts() {
  const fieldId = useId();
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
    <div className="page">
      <PageHeader
        title={t("hub.title")}
        actions={
        <div className="tabs" role="tablist" aria-label={t("hub.title")}>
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
        }
      />

      {notice ? <div className="banner ok" role="status">{notice}</div> : null}
      {err ? <ErrorBanner message={err} /> : null}

      {tab === "contacts" ? (
        <div className="hub-split">
          <form className="card section-card hub-form" onSubmit={(e) => void submitContact(e)} aria-labelledby={`${fieldId}-c-title`}>
            <header className="card-head">
              <div className="card-head-text">
                <h2 id={`${fieldId}-c-title`}>{editingContactId ? t("hub.editContact") : t("hub.addContact")}</h2>
              </div>
            </header>
            <div className="form-grid">
              <div className="field span-2">
                <label htmlFor={`${fieldId}-c-addr`}>{t("hub.contactEmail")}</label>
                <input
                  id={`${fieldId}-c-addr`}
                  type="email"
                  required
                  disabled={Boolean(editingContactId)}
                  placeholder="name@example.com"
                  value={cAddr}
                  onChange={(e) => setCAddr(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor={`${fieldId}-c-name`}>{t("hub.contactName")}</label>
                <input
                  id={`${fieldId}-c-name`}
                  value={cName}
                  onChange={(e) => setCName(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor={`${fieldId}-c-org`}>{t("hub.contactOrg")}</label>
                <input
                  id={`${fieldId}-c-org`}
                  value={cOrg}
                  onChange={(e) => setCOrg(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor={`${fieldId}-c-phone`}>{t("hub.contactPhone")}</label>
                <input
                  id={`${fieldId}-c-phone`}
                  type="tel"
                  value={cPhone}
                  onChange={(e) => setCPhone(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor={`${fieldId}-c-note`}>{t("hub.contactNote")}</label>
                <input
                  id={`${fieldId}-c-note`}
                  value={cNote}
                  onChange={(e) => setCNote(e.target.value)}
                />
              </div>
            </div>
            <div className="card-foot card-foot--spread">
              <label htmlFor={`${fieldId}-c-vip`} className="check small">
                <input
                  id={`${fieldId}-c-vip`}
                  type="checkbox"
                  checked={cVip}
                  onChange={(e) => setCVip(e.target.checked)}
                />
                ★ {t("hub.contactVip")}
              </label>
              <div className="row g-6">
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

          <div className="hub-main">
          <div className="toolbar spread">
            <label htmlFor={`${fieldId}-c-search`} className="sr-only">
              {t("common.search")}
            </label>
            <input
              id={`${fieldId}-c-search`}
              className="search maxw-320"
              type="search"
              aria-label={t("common.search")}
              placeholder={t("common.search")}
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            <div className="tabs" role="group" aria-label={t("hub.vipOnly")}>
              <button
                type="button"
                aria-pressed={!vipOnly}
                className={!vipOnly ? "active" : ""}
                onClick={() => setVipOnly(false)}
              >
                {t("hub.allContacts")}
              </button>
              <button
                type="button"
                aria-pressed={vipOnly}
                className={vipOnly ? "active" : ""}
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
            <div className="card card--flush hub-list">
              {(contacts.data?.items ?? []).map((ct) => (
                <div key={ct.id} className="hub-row">
                  <Monogram name={ct.name || ct.address} />
                  <div className="hub-row-main">
                    <div className="row g-6 items-center wrap">
                      {ct.isVip ? <span className="chip chip--lemon">★ VIP</span> : null}
                      <b>{ct.name || ct.address}</b>
                      {ct.org ? <span className="faint">({ct.org})</span> : null}
                    </div>
                    <div className="addr muted t-sm">
                      {ct.address}
                      {ct.phone ? ` | ${ct.phone}` : ""}
                    </div>
                    {ct.note ? (
                      <div className="faint t-xs mt-2">
                        {ct.note}
                      </div>
                    ) : null}
                  </div>
                  <div className="hub-row-actions">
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
        </div>
      ) : null}

      {tab === "templates" ? (
        <div className="hub-split">
          <form className="card section-card hub-form" onSubmit={(e) => void submitTemplate(e)} aria-labelledby={`${fieldId}-t-title`}>
            <header className="card-head">
              <div className="card-head-text">
                <h2 id={`${fieldId}-t-title`}>{editingTemplateId ? t("hub.editTemplate") : t("hub.addTemplate")}</h2>
              </div>
            </header>
            <div className="form-grid">
              <div className="field span-2">
                <label htmlFor={`${fieldId}-t-name`}>{t("hub.templateName")}</label>
                <input
                  id={`${fieldId}-t-name`}
                  required
                  value={tName}
                  onChange={(e) => setTName(e.target.value)}
                />
              </div>
              <div className="field span-2">
                <label htmlFor={`${fieldId}-t-subject`}>{t("hub.templateSubject")}</label>
                <input
                  id={`${fieldId}-t-subject`}
                  value={tSubject}
                  onChange={(e) => setTSubject(e.target.value)}
                />
              </div>
              <div className="field span-2">
                <label htmlFor={`${fieldId}-t-body`}>{t("hub.templateBody")}</label>
                <textarea
                  id={`${fieldId}-t-body`}
                  className="w-full resize-v"
                  rows={6}
                  value={tBody}
                  onChange={(e) => setTBody(e.target.value)}
                />
              </div>
            </div>
            <div className="card-foot">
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

          <div className="hub-main">
          {templates.error ? <ErrorBanner message={templates.error} /> : null}
          {(templates.loading || !templates.data) && !templates.error ? <Loading /> : null}
          {templates.data && templates.data.items.length === 0 ? (
            <EmptyState art="mailbox" title={t("hub.noTemplates")} />
          ) : (
            <div className="card card--flush hub-list">
              {(templates.data?.items ?? []).map((tpl) => (
                <div key={tpl.id} className="hub-row hub-row--stack">
                  <div className="row spread wrap">
                    <div>
                      <b>{tpl.name}</b>
                      {tpl.subject ? (
                        <span className="muted ml-8 t-sm">
                          {tpl.subject}
                        </span>
                      ) : null}
                    </div>
                    <div className="row wrap g-6">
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
                  <div className="muted pre-wrap t-sm">
                    {tpl.bodyText.slice(0, 300)}
                  </div>
                </div>
              ))}
            </div>
          )}
          </div>
        </div>
      ) : null}

      {tab === "calendar" ? (
        <div className="stack g-10 hub-calendar">
          {events.error ? <ErrorBanner message={events.error} /> : null}
          {(events.loading || !events.data) && !events.error ? <Loading /> : null}
          {events.data && events.data.items.length === 0 ? (
            <EmptyState art="mailbox" title={t("hub.noEvents")} />
          ) : (
            (events.data?.items ?? []).map((ev) => (
              <div key={ev.id} className="card hub-event">
                <div className="stack g-4">
                  <div className="row g-8 items-center">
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
                    <div className="muted t-sm">
                      🕒 {fullTime(ev.startsAt)}
                      {ev.endsAt ? ` → ${fullTime(ev.endsAt)}` : ""}
                    </div>
                  ) : null}
                  {ev.location ? (
                    <div className="faint t-xs">
                      📍 {ev.location}
                    </div>
                  ) : null}
                  {ev.organizer ? (
                    <div className="faint addr t-xs">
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
                <div className="mt-10">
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
