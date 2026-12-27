# MailVault IMAP/SMTP gateway

Lets a MailVault alias be added to the Gmail app, Outlook, Apple Mail, Thunderbird — any IMAP/SMTP
client — and get new-mail notifications like a normal mailbox.

```
 Mail app ──IMAPS 993 / SMTPS 465──▶ gateway (this, VPS) ──HTTPS, HMAC-signed──▶ MailVault Worker /gw/v1/*
   (STARTTLS 143 / 587 too)            stateless, no mail at rest                 D1 (UIDs, flags) + R2 (raw .eml)
```

Cloudflare Workers cannot accept inbound TCP, so this small Node 22 service runs on a VPS
(GreenCloud Hanoi, `vps01`). It keeps nothing on disk: UIDs, flags and app passwords live in D1,
message bytes in R2; the VPS only holds an in-memory cache. Full design: `docs/imap-gateway/SPEC.md`.

## Pieces

| Path | What |
| --- | --- |
| `src/imap/` | IMAP4rev1 server: parser, sequence sets, MIME/BODYSTRUCTURE, SEARCH, session state machine |
| `src/smtp/server.ts` | SMTP submission on [`smtp-server`](https://nodemailer.com/extras/smtp-server/) (AUTH required, TLS required) |
| `src/api.ts` | Signed client for the Worker gateway API |
| `src/notifier.ts` | Change watcher: WebSocket push from the Worker's MailboxHub + 15 s poll |
| `src/health.ts` | `/health` JSON + status page; autoconfig / autodiscover XML |
| `deploy/` | systemd unit, fail2ban filter + jail, certbot deploy hook, env template, `install.sh` |
| `../../scripts/deploy-gateway.sh` | Build → upload → install on the VPS (`--status`, `--rollback`) |

## Develop & test

```bash
cd apps/mail-gateway
npm ci
npm test                 # unit tests (parser, MIME, search, signing)
npm run test:integration # wrangler dev worker + gateway + imapflow + nodemailer (needs apps/worker deps)
```

## Deploy

```bash
GW_SSH_KEY=/workspace/work/keys/greencloud_gw GW_SSH_KNOWN_HOSTS=/workspace/work/keys/known_hosts \
  scripts/deploy-gateway.sh
```

`install.sh` creates the `mvgw` user, installs the release under `/opt/mail-gateway/releases/<stamp>`,
points `/opt/mail-gateway/current` at it, installs the systemd unit + fail2ban jail, issues a Let's
Encrypt certificate for `imap.tungjp.store` + `smtp.tungjp.store` (HTTP-01 on :80) when DNS points
here, and restarts the service. `/etc/mail-gateway/gateway.env` is created once (GW_MODE=disabled) and
never overwritten.

### Going live

1. Worker in production with migration `0050_imap_gateway.sql` and secrets `GATEWAY_SHARED_SECRET`
   (and optionally `GATEWAY_PASSWORD_PEPPER`), `GATEWAY_ORIGIN=https://mvgw.tungjp.store` attached as
   a Worker custom domain **without** Cloudflare Access.
2. On the VPS, edit `/etc/mail-gateway/gateway.env`: `GW_MODE=live`, `GW_API_BASE=https://mvgw.tungjp.store`,
   `GW_SHARED_SECRET=<same secret>`; `systemctl restart mail-gateway`.
3. `https://imap.tungjp.store/` shows "Đang hoạt động"; create an app password in MailVault → Settings.

## Operations

- Logs: `journalctl -u mail-gateway -f` (JSON lines; failed logins also print `MVGW_AUTH_FAIL ip=…`).
- Bans: `fail2ban-client status mail-gateway`.
- Cert renewal: `certbot.timer` (Ubuntu default) → deploy hook copies the cert and `systemctl reload`.
- Health: `curl -s http://127.0.0.1:8025/health` or https://imap.tungjp.store/.
- Rollback: `scripts/deploy-gateway.sh --rollback`.
