# Gmail-exit — "Rời Gmail trong 2 phút"

Gmail stops fetching outside mail over POP (and drops Gmailify on Gmail web) in January 2027; new
setups have been closed since January 2026. It keeps "Send mail as" over SMTP (confirmed in Google's
16 Dec 2026 update), and the Gmail phone app still adds outside IMAP accounts (source:
https://support.google.com/mail/answer/17101213, checked 28 Dec 2026). Everyone who gathers a
custom-domain mailbox into Gmail on the web by POP stops receiving that mail there. Gmail-exit turns that into a two-minute move
to MailVault, on top of the IMAP/SMTP gateway that is already live (imap.tungjp.store:993 /
smtp.tungjp.store:465, PR #56).

| Piece | Where | What |
| --- | --- | --- |
| Public page | `apps/web/src/pages/GmailExit.tsx`, `pages/gmail-exit/copy.ts` | `/gmail-exit` (also `/#/gmail-exit`), VI / EN / JA with its own language switch (`?lang=ja`), steps, server values with copy buttons, importer pitch, per-account price comparison, FAQ, sources |
| Landing band | `pages/Landing.tsx` | one hairline band under the hero linking to `/gmail-exit` |
| Setup wizard | `pages/gmail-exit/GmailExitWizard.tsx` | Settings › Rời Gmail (`/settings/move`): address → app password → per-app steps (Gmail app, Gmail web Send-as, Outlook, Apple Mail `.mobileconfig`) with copy buttons → live test → old mail |
| Live test | `GET /api/gateway/app-passwords/:id/activity`, `GET /api/gateway/health` | polls the gateway sign-in audit for *this* password (IMAP / SMTP ok, newest failure with a fix-it message), and reads the gateway's public `/health` |
| Importer UI | `pages/gmail-exit/ImportPanel.tsx` | Gmail preset or any IMAP, scope (all / inbox), since-date, progress, pause / resume / cancel, re-enter password after an auth failure |
| Importer API (owner) | `apps/worker/src/routes/import-admin.ts` | `/api/import/status`, `/api/import/jobs` (GET, POST), `/api/import/jobs/:id` (GET, DELETE = cancel), `/:id/pause`, `/:id/resume` |
| Importer state | `apps/worker/src/import/jobs.ts`, migration `0054_gmail_exit_import.sql` | jobs, per-folder cursors, counters, lease, sealed credential |
| Importer API (gateway) | `apps/worker/src/routes/gateway.ts` | signed `/gw/v1/import/{claim,progress,known,message,finish}` |
| Fetch worker | `apps/mail-gateway/src/importer/` | poll loop, runner, imapflow source, SSRF guard — **off unless `GW_IMPORT=on`** |
| Ingest | `apps/worker/src/mail/ingest.ts` | `import` option: keeps INTERNALDATE, no flood limits / blocked list, no DKIM re-verification, no owner rules, no DSN, no notifications |

Design of the importer, security and limits: [IMPORTER.md](./IMPORTER.md).

## Pricing hook

The page compares per-seat Google Workspace Business Starter ($7 / person / month, annual — from
https://workspace.google.com/pricing, December 2026) with MailVault's per-account plans read from
`SAAS_PLAN_CATALOG` (Free $0: 1 domain, 5 addresses; Pro $9: 5 domains, 50 addresses). The slider shows
the monthly saving. **Owner decision**: the page states IMAP/SMTP is included on Free; the research plan
floated $3–4/month for a "Personal" tier — if that tier is created, only the catalog changes.
