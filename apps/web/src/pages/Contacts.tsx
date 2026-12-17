import { useState } from "react";
import { api, ApiClientError } from "../lib/api";
import { useAsync } from "../lib/useAsync";
import { useComposeDock } from "../lib/composeDock";
import { fullTime } from "../lib/format";
import { t } from "../lib/i18n";
import { Link } from "../lib/router";
import { EmptyState, ErrorBanner, Loading } from "../components/ui";

type HubTab = "contacts" | "templates" | "calendar";

/**
 * Phase 4: Contacts VIP Hub, Quick Canned Templates Manager, and Calendar RSVP Agenda.
 */
export function Contacts() {
  const [tab, setTab] = useState<HubTab>("contacts");
  const [q, setQ] = useState("");
  const [vipOnly, setVipOnly] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // Add contact form
  const [cAddr, setCAddr] = useState("");
  const [cName, setCName] = useState("");
  const [cOrg, setCOrg] = useState("");
  const [cPhone, setCPhone] = useState("");
  const [cNote, setCNote] = useState("");
  const [cVip, setCVip] = useState(false);

  // Add template form
  const [tName, setTName] = useState("");
  const [tSubject, setTSubject] = useState("");
  const [tBody, setTBody] = useState("");

  const { openCompose } = useComposeDock();

  const contacts = useAsync(() => api.listContacts(q.trim() || undefined, vipOnly), [q, vipOnly]);
  const templates = useAsync(() => api.listTemplates(), []);
  const events = useAsync(() => api.listCalendarEvents(100), []);

  async function submitContact(e: React.FormEvent) {
    e.preventDefault();
    if (!cAddr.trim()) return;
    setErr(null);
    setNotice(null);
    try {
      await api.saveContact({
        address: cAddr.trim(),
        name: cName.trim() || null,
        org: cOrg.trim() || null,
        phone: cPhone.trim() || null,
        note: cNote.trim() || null,
        isVip: cVip,
      });
      setCAddr("");
      setCName("");
      setCOrg("");
      setCPhone("");
      setCNote("");
      setCVip(false);
      setNotice(t("common.saved"));
      contacts.reload();
    } catch (e) {
      setErr(e instanceof ApiClientError ? e.message : t("common.saveFail"));
    }
  }

  async function submitTemplate(e: React.FormEvent) {
    e.preventDefault();
    if (!tName.trim()) return;
    setErr(null);
    setNotice(null);
    try {
      await api.createTemplate({
        name: tName.trim(),
        subject: tSubject,
        bodyText: tBody,
      });
      setTName("");
      setTSubject("");
      setTBody("");
      setNotice(t("composer.templateSaved"));
      templates.reload();
    } catch (e) {
      setErr(e instanceof ApiClientError ? e.message : t("common.saveFail"));
    }
  }

  return (
    <div className="page">
      <div className="page-head">
        <h1>{t("hub.title")}</h1>
        <div className="tabs">
          <button
            type="button"
            className={tab === "contacts" ? "active" : ""}
            onClick={() => setTab("contacts")}
          >
            {t("hub.tabContacts")}
          </button>
          <button
            type="button"
            className={tab === "templates" ? "active" : ""}
            onClick={() => setTab("templates")}
          >
            {t("hub.tabTemplates")}
          </button>
          <button
            type="button"
            className={tab === "calendar" ? "active" : ""}
            onClick={() => setTab("calendar")}
          >
            {t("hub.tabCalendar")}
          </button>
        </div>
      </div>

      {notice ? <div className="banner ok">{notice}</div> : null}
      {err ? <ErrorBanner message={err} /> : null}

      {tab === "contacts" ? (
        <div className="stack" style={{ gap: 16 }}>
          <form className="card stack" style={{ gap: 10 }} onSubmit={submitContact}>
            <b>{t("hub.addContact")}</b>
            <div className="row wrap" style={{ gap: 8 }}>
              <input
                className="search"
                type="email"
                required
                placeholder={t("hub.contactEmail")}
                value={cAddr}
                onChange={(e) => setCAddr(e.target.value)}
                style={{ flex: "1 1 220px" }}
              />
              <input
                className="search"
                placeholder={t("hub.contactName")}
                value={cName}
                onChange={(e) => setCName(e.target.value)}
                style={{ flex: "1 1 180px" }}
              />
              <input
                className="search"
                placeholder={t("hub.contactOrg")}
                value={cOrg}
                onChange={(e) => setCOrg(e.target.value)}
                style={{ flex: "1 1 160px" }}
              />
              <input
                className="search"
                placeholder={t("hub.contactPhone")}
                value={cPhone}
                onChange={(e) => setCPhone(e.target.value)}
                style={{ flex: "1 1 140px" }}
              />
            </div>
            <div className="row spread wrap" style={{ gap: 8 }}>
              <input
                className="search"
                placeholder={t("hub.contactNote")}
                value={cNote}
                onChange={(e) => setCNote(e.target.value)}
                style={{ flex: "1 1 280px" }}
              />
              <label className="check small">
                <input
                  type="checkbox"
                  checked={cVip}
                  onChange={(e) => setCVip(e.target.checked)}
                />
                ★ {t("hub.contactVip")}
              </label>
              <button type="submit" className="primary small">
                {t("common.save")}
              </button>
            </div>
          </form>

          <div className="row spread wrap" style={{ gap: 8 }}>
            <input
              className="search"
              type="search"
              placeholder={t("common.search")}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              style={{ maxWidth: 320 }}
            />
            <div className="row" style={{ gap: 6 }}>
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

          {contacts.loading && !contacts.data ? <Loading /> : null}
          {contacts.data && contacts.data.items.length === 0 ? (
            <EmptyState art="alias" title={t("hub.noContacts")} />
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {(contacts.data?.items ?? []).map((ct) => (
                <div key={ct.id} className="card row spread wrap" style={{ gap: 10 }}>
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
                      onClick={() => {
                        void api
                          .updateContact(ct.id, { isVip: !ct.isVip })
                          .then(() => contacts.reload());
                      }}
                    >
                      {ct.isVip ? "★" : "☆"} VIP
                    </button>
                    <button
                      type="button"
                      className="small danger"
                      onClick={() => {
                        void api.deleteContact(ct.id).then(() => contacts.reload());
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
          <form className="card stack" style={{ gap: 10 }} onSubmit={submitTemplate}>
            <b>{t("hub.addTemplate")}</b>
            <div className="row wrap" style={{ gap: 8 }}>
              <input
                className="search"
                required
                placeholder={t("hub.templateName")}
                value={tName}
                onChange={(e) => setTName(e.target.value)}
                style={{ flex: "1 1 200px" }}
              />
              <input
                className="search"
                placeholder={t("hub.templateSubject")}
                value={tSubject}
                onChange={(e) => setTSubject(e.target.value)}
                style={{ flex: "2 1 260px" }}
              />
            </div>
            <textarea
              className="search"
              rows={4}
              placeholder={t("hub.templateBody")}
              value={tBody}
              onChange={(e) => setTBody(e.target.value)}
              style={{ width: "100%" }}
            />
            <div className="row-end">
              <button type="submit" className="primary small">
                {t("common.save")}
              </button>
            </div>
          </form>

          {templates.loading && !templates.data ? <Loading /> : null}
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
                    <div className="row" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="small primary"
                        onClick={() =>
                          openCompose({ initialSubject: tpl.subject, initialBody: tpl.bodyText })
                        }
                      >
                        {t("hub.composeTo")}
                      </button>
                      <button
                        type="button"
                        className="small danger"
                        onClick={() => {
                          void api.deleteTemplate(tpl.id).then(() => templates.reload());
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
          {events.loading && !events.data ? <Loading /> : null}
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
                      🕒 {ev.startsAt}
                      {ev.endsAt ? ` -> ${ev.endsAt}` : ""}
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
    </div>
  );
}
